import AVFoundation
import Speech

// Native voice: Apple's speech recognizer for what the person says, and JARVIS's
// British voice for replies. Listening stops while a reply is spoken so the
// assistant never hears itself.
//
// Two ways to hear the person, tried in this order, because Apple's recognizer
// is not always usable (it needs Speech permission, a locale the device
// supports, and a working recognizer on that iOS version):
//   1. Apple's recognizer, server model first, then the on-device model.
//   2. Recording the phrase and posting it to /api/transcribe, the same free
//      cascade the website and Life Log use.
// Whatever happens, the reason is put on screen instead of failing silently.
@MainActor
final class Voice: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    /// Which of the two ways is hearing the person right now.
    enum Route: String {
        case idle, apple, onDevice, server

        var label: String {
            switch self {
            case .idle: return "Not listening"
            case .apple: return "Apple's speech recognizer"
            case .onDevice: return "Apple's on-device speech recognizer"
            case .server: return "The server (Groq Whisper)"
            }
        }
    }

    @Published private(set) var listening = false
    @Published private(set) var speaking = false
    @Published private(set) var partial = ""
    @Published private(set) var route: Route = .idle
    /// Something worth saying that is not a failure ("Didn't catch that.").
    @Published var notice: String?
    /// A real failure: permission refused, no microphone, the server down.
    @Published var error: String?

    private var engine = AVAudioEngine()
    private let synthesizer = AVSpeechSynthesizer()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    // Removing a tap that was never installed raises an exception, so track it.
    private var tapInstalled = false
    private var silence: Task<Void, Never>?
    private var onFinal: ((String) -> Void)?
    private var onSpoken: (() -> Void)?

    // The recorder used when Apple's recognizer cannot run.
    private var recorder: AVAudioRecorder?
    private var meter: Timer?
    private var deadline: Timer?
    private var clipURL: URL?
    private var heardSound = false
    private var quietTicks = 0

    // Stops the fallbacks from bouncing: one try per way of hearing the person.
    private var triedOnDevice = false
    private var triedServer = false
    private var startedAt = Date()

    // How long a pause ends what the person is saying.
    private let endOfSpeech: Duration = .milliseconds(1600)
    // The recorder fallback: give up after this long, and end this long after
    // the person stops talking.
    private let longestClip: TimeInterval = 20
    private let quietEnd: TimeInterval = 1.4

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    // MARK: - Permissions

    struct Permissions {
        var microphone = false
        var speech = false
    }

    /// The OS state right now, asking only when the person has never been asked.
    func permissions(asking: Bool = true) async -> Permissions {
        var result = Permissions()
        switch AVAudioApplication.shared.recordPermission {
        case .granted: result.microphone = true
        case .denied: result.microphone = false
        default: result.microphone = asking ? await AVAudioApplication.requestRecordPermission() : false
        }
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized:
            result.speech = true
        case .denied, .restricted:
            result.speech = false
        default:
            if asking {
                result.speech = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                    SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0 == .authorized) }
                }
            } else {
                result.speech = false
            }
        }
        return result
    }

    /// Kept for callers that only care whether talking is possible at all.
    func authorize() async -> Bool {
        let allowed = await permissions()
        if !allowed.microphone {
            error = "Microphone access is off for The Third Eye. Settings > Privacy & Security > Microphone, then turn it on for The Third Eye."
        }
        return allowed.microphone
    }

    // MARK: - The recognizer

    /// The first locale the device can actually recognize, starting with the
    /// phone's own language. An unsupported locale used to leave the app with a
    /// recognizer that reported itself unavailable, so nothing ever started.
    static func makeRecognizer() -> SFSpeechRecognizer? {
        let supported = SFSpeechRecognizer.supportedLocales()
        func matches(_ locale: Locale) -> Locale? {
            let wanted = locale.identifier.replacingOccurrences(of: "_", with: "-").lowercased()
            let language = locale.language.languageCode?.identifier.lowercased()
            return supported.first { candidate in
                let identifier = candidate.identifier.replacingOccurrences(of: "_", with: "-").lowercased()
                if identifier == wanted { return true }
                // en-IN is not offered everywhere; en-GB or en-US is the same language.
                return language != nil && candidate.language.languageCode?.identifier.lowercased() == language
            }
        }
        for locale in [Locale.current, Locale(identifier: "en-IN"), Locale(identifier: "en-GB"), Locale(identifier: "en-US")] {
            if let match = matches(locale), let recognizer = SFSpeechRecognizer(locale: match) { return recognizer }
        }
        return SFSpeechRecognizer(locale: Locale.current)
    }

    // MARK: - Listening

    /// Listens until the person pauses, then hands over what they said (empty
    /// when they said nothing).
    func listen(onFinal: @escaping (String) -> Void) async {
        guard !listening else { return }
        stopSpeaking()
        error = nil
        notice = nil
        partial = ""
        heardSound = false
        quietTicks = 0
        triedOnDevice = false
        triedServer = false
        startedAt = Date()
        self.onFinal = onFinal

        let allowed = await permissions()
        guard allowed.microphone else {
            error = "Microphone access is off for The Third Eye. Settings > Privacy & Security > Microphone, then turn it on for The Third Eye."
            self.onFinal = nil
            return
        }
        if allowed.speech, startApple(onDevice: false) { return }
        if allowed.speech, startApple(onDevice: true) { return }
        if allowed.speech {
            notice = "Apple's speech recognizer isn't available, so I'm using the server."
        } else {
            notice = "Speech Recognition is off for The Third Eye, so I'm using the server."
        }
        startServer()
    }

    /// Starts Apple's recognizer. Returns false when it cannot run at all, so the
    /// caller can try the on-device model or the server instead.
    private func startApple(onDevice: Bool) -> Bool {
        guard let recognizer = Voice.makeRecognizer() else { return false }
        if onDevice, !recognizer.supportsOnDeviceRecognition { return false }
        if !onDevice, !recognizer.isAvailable { return false }

        stopApple()
        let audio = AVAudioSession.sharedInstance()
        // Made before the do block: the tap and the recognition task below both
        // need it, and self.request alone is optional there.
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        // The server model is more accurate, above all for Indian English, but
        // it needs a connection; the on-device model is the fallback.
        request.requiresOnDeviceRecognition = onDevice
        do {
            // .measurement: no echo cancellation or gain control, which is what
            // dictation wants. Listening stops before a reply is spoken, so the
            // assistant cannot hear itself.
            try audio.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
            self.request = request

            // A fresh engine each time: a stopped one can keep a stale input
            // format, and installing a tap on that raises an exception.
            engine = AVAudioEngine()
            let input = engine.inputNode
            var format = input.outputFormat(forBus: 0)
            if format.sampleRate <= 0 || format.channelCount == 0 { format = input.inputFormat(forBus: 0) }
            guard format.sampleRate > 0, format.channelCount > 0 else {
                self.error = "The microphone isn't ready. Lock and unlock the phone, then try again."
                stopListening()
                return true
            }
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                request.append(buffer)
            }
            tapInstalled = true
            engine.prepare()
            try engine.start()
        } catch {
            self.error = "Couldn't start the microphone: \(error.localizedDescription)"
            stopListening()
            return true
        }

        listening = true
        route = onDevice ? .onDevice : .apple
        triedOnDevice = triedOnDevice || onDevice
        task = recognizer.recognitionTask(with: request) { [weak self] result, err in
            Task { @MainActor in
                guard let self, self.listening else { return }
                if let result {
                    let text = result.bestTranscription.formattedString
                    self.heardSound = self.heardSound || !text.isEmpty
                    self.partial = text
                    if result.isFinal { self.finish() } else { self.armSilenceTimer() }
                } else if err != nil {
                    // A recognizer that never produced a word: try the other one
                    // rather than handing back nothing.
                    self.recover()
                }
            }
        }
        return true
    }

    /// The recognizer stopped without a transcript: on-device next, then the
    /// server, then say so.
    private func recover() {
        guard listening else { return }
        if route == .apple, !triedOnDevice, startApple(onDevice: true) { return }
        if !triedServer, startServer() { return }
        if partial.isEmpty {
            error = "The speech recognizer stopped before it heard anything. Try again."
        }
        finish()
    }

    private func armSilenceTimer() {
        silence?.cancel()
        silence = Task { [endOfSpeech] in
            try? await Task.sleep(for: endOfSpeech)
            guard !Task.isCancelled else { return }
            finish()
        }
    }

    // MARK: - The server

    /// Records the phrase and lets /api/transcribe hear it: the free Groq
    /// Whisper cascade the website and Life Log already use.
    @discardableResult
    private func startServer() -> Bool {
        guard !triedServer else { return false }
        stopApple()
        triedServer = true
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000,
        ]
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
            let next = try AVAudioRecorder(url: url, settings: settings)
            next.isMeteringEnabled = true
            guard next.record() else {
                self.error = "Couldn't start the microphone."
                return false
            }
            recorder = next
            clipURL = url
        } catch {
            self.error = "Couldn't start the microphone: \(error.localizedDescription)"
            return false
        }

        listening = true
        route = .server
        startedAt = Date()
        meter = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.sampleLevel() }
        }
        deadline = Timer.scheduledTimer(withTimeInterval: longestClip, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.finish() }
        }
        return true
    }

    /// Ends the clip shortly after the person stops talking.
    private func sampleLevel() {
        guard let recorder else { return }
        recorder.updateMeters()
        let peak = recorder.peakPower(forChannel: 0)
        if peak > -38 {
            heardSound = true
            quietTicks = 0
            return
        }
        guard heardSound else {
            // Never start a clip that is only room noise.
            if Date().timeIntervalSince(startedAt) > longestClip { finish() }
            return
        }
        quietTicks += 1
        if Double(quietTicks) * 0.1 >= quietEnd { finish() }
    }

    // MARK: - Finishing

    private func finish() {
        guard listening else { return }
        let said = partial.trimmingCharacters(in: .whitespacesAndNewlines)
        if route == .server {
            stopRecordingOnly()
            listening = false
            route = .idle
            Task { await transcribeClip() }
            return
        }
        deliver(said)
    }

    /// Sends the recorded clip and hands the text back like any other result.
    private func transcribeClip() async {
        let deliverTo = onFinal
        defer { onFinal = nil }
        guard let url = clipURL else { deliverTo?(""); return }
        defer { _ = try? FileManager.default.removeItem(at: url); clipURL = nil }
        guard let data = try? Data(contentsOf: url), data.count > 2000 else {
            notice = "Didn't catch that. Tap the mic and speak again."
            deliverTo?("")
            return
        }
        struct Heard: Decodable {
            let text: String?
            let provider: String?
            let error: String?
        }
        do {
            let reply = try await API.upload("/api/transcribe", field: "audio", files: [("voice.m4a", "audio/mp4", data)])
            let heard = try JSONDecoder().decode(Heard.self, from: reply)
            if let failure = heard.error, (heard.text ?? "").isEmpty {
                self.error = "The server couldn't transcribe that: \(failure)"
                deliverTo?("")
                return
            }
            let text = (heard.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { notice = "Didn't catch that. Tap the mic and speak again." }
            deliverTo?(text)
        } catch {
            self.error = "Couldn't transcribe that: \(error.localizedDescription)"
            deliverTo?("")
        }
    }

    private func deliver(_ text: String) {
        let deliverTo = onFinal
        stopListening()
        if text.isEmpty { notice = "Didn't catch that. Tap the mic and speak again." }
        deliverTo?(text)
    }

    func stopListening() {
        silence?.cancel()
        silence = nil
        stopRecordingOnly()
        stopApple()
        onFinal = nil
        listening = false
        route = .idle
    }

    private func stopRecordingOnly() {
        meter?.invalidate()
        meter = nil
        deadline?.invalidate()
        deadline = nil
        recorder?.stop()
        recorder = nil
    }

    private func stopApple() {
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
    }

    // MARK: - Speaking

    func speak(_ text: String, then: (() -> Void)? = nil) {
        let clean = Voice.speakable(text)
        guard !clean.isEmpty else { then?(); return }
        stopListening()
        try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try? AVAudioSession.sharedInstance().setActive(true)
        onSpoken = then
        let utterance = AVSpeechUtterance(string: clean)
        utterance.voice = Voice.best(language: "en-GB", gender: .male)
        utterance.pitchMultiplier = 0.92
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        speaking = true
        synthesizer.speak(utterance)
    }

    func stopSpeaking() {
        onSpoken = nil
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
        speaking = false
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            self.speaking = false
            let next = self.onSpoken
            self.onSpoken = nil
            next?()
        }
    }

    /// The best installed voice for an accent, preferring the gender asked for, then premium and enhanced
    /// voices over compact ones. JARVIS is a British man (en-GB, male), as on the website (frontend/src/lib/systems.ts).
    nonisolated static func best(language: String, gender: AVSpeechSynthesisVoiceGender) -> AVSpeechSynthesisVoice? {
        let accent = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == language }
        let matching: [AVSpeechSynthesisVoice] = gender == .unspecified ? [] : accent.filter { $0.gender == gender }
        return (matching.isEmpty ? accent : matching).max { $0.quality.rawValue < $1.quality.rawValue }
            ?? AVSpeechSynthesisVoice(language: language)
    }

    /// Markdown and links read badly aloud: speak the words only.
    static func speakable(_ text: String) -> String {
        var s = text
        s = s.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"https?://\S+"#, with: "", options: .regularExpression)
        s = s.replacingOccurrences(of: #"[*_`#>|]"#, with: "", options: .regularExpression)
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// What the phone and the server can do for voice right now, shown in Settings
// so a failure says which part is missing instead of just not working.
struct VoiceCheck: Equatable {
    var microphone = false
    var speech = false
    var locale = ""
    var recognizerAvailable = false
    var onDevice = false

    var summary: String {
        if !microphone { return "The microphone is not allowed for The Third Eye." }
        if !speech { return "Speech Recognition is not allowed; voice goes through the server." }
        if locale.isEmpty { return "No speech recognizer is installed for this language; voice goes through the server." }
        if !recognizerAvailable { return "Apple's recognizer is not available right now; voice goes through the server." }
        return "Ready: Apple's recognizer for \(locale), with the server as the fallback."
    }

    @MainActor
    static func read() async -> VoiceCheck {
        var check = VoiceCheck()
        let allowed = await Voice().permissions(asking: false)
        check.microphone = allowed.microphone
        check.speech = allowed.speech
        guard allowed.speech, let recognizer = Voice.makeRecognizer() else { return check }
        check.locale = recognizer.locale.identifier.replacingOccurrences(of: "_", with: "-")
        check.recognizerAvailable = recognizer.isAvailable
        check.onDevice = recognizer.supportsOnDeviceRecognition
        return check
    }
}
