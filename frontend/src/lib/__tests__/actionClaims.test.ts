import { describe, expect, it } from "vitest";
import { asksForRecordWrite, claimsRecordWrite, isWriteCall, writeClaims } from "@/lib/actionClaims";

describe("isWriteCall", () => {
  it("counts a task, reminder or note write", () => {
    expect(isWriteCall("manage_tasks", { action: "create", title: "Follow up" })).toBe(true);
    expect(isWriteCall("manage_tasks", { action: "update", id: "t1", status: "done" })).toBe(true);
    expect(isWriteCall("manage_reminders", { action: "set", title: "Call mom", fire_at: "2026-12-20T09:00:00Z" })).toBe(true);
    expect(isWriteCall("manage_notes", { action: "create", title: "Idea" })).toBe(true);
    expect(isWriteCall("automate", { action: "schedule" })).toBe(true);
  });

  it("does not count reads, or tools that only hand over a link", () => {
    expect(isWriteCall("manage_tasks", { action: "search" })).toBe(false);
    expect(isWriteCall("manage_tasks", {})).toBe(false);
    expect(isWriteCall("manage_reminders", { action: "list" })).toBe(false);
    expect(isWriteCall("manage_calendar", { action: "add" })).toBe(false);
    expect(isWriteCall("communicate", { action: "email", to: "a@b.co" })).toBe(false);
    expect(isWriteCall("web_search", { query: "x" })).toBe(false);
  });
});

describe("claimsRecordWrite", () => {
  it("catches the reply that got through with no row behind it", () => {
    expect(claimsRecordWrite("Task Follow up on the verification run created and assigned to Anchit.")).toBe(true);
  });

  it("catches first-person claims", () => {
    expect(claimsRecordWrite("Done - I've added it to your task list.")).toBe(true);
    expect(claimsRecordWrite("I scheduled the reminder for 9am tomorrow.")).toBe(true);
    expect(claimsRecordWrite("Your note has been saved.")).toBe(true);
  });

  it("leaves a plain answer, a proposal and reporting on the user's own records alone", () => {
    expect(claimsRecordWrite("It is 4:12pm in Kolkata.")).toBe(false);
    expect(claimsRecordWrite("Should I create a task called Follow up? Tap Confirm to do it.")).toBe(false);
    expect(claimsRecordWrite("You completed two tasks yesterday.")).toBe(false);
    expect(claimsRecordWrite("Here's a draft you can send yourself: Hi team, ...")).toBe(false);
  });

  it("names the sentence it caught, for the log", () => {
    const claims = writeClaims("Sure.\nTask X created and assigned to Anchit.");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toContain("Task X created");
  });
});

describe("asksForRecordWrite", () => {
  it("recognises a request to make or change something", () => {
    expect(asksForRecordWrite("create a task called Follow up on the verification run, assigned to Anchit")).toBe(true);
    expect(asksForRecordWrite("add a reminder to call mom at 5")).toBe(true);
    expect(asksForRecordWrite("remind me to send the invoice tomorrow")).toBe(true);
    expect(asksForRecordWrite("save a note that the plumber comes Tuesday")).toBe(true);
    expect(asksForRecordWrite("delete the task about invoices")).toBe(true);
    expect(asksForRecordWrite("mark the groceries task done")).toBe(true);
    expect(asksForRecordWrite("send an email to ada@x.com about the deck")).toBe(true);
    expect(asksForRecordWrite("schedule a meeting with Priya on Friday")).toBe(true);
    expect(asksForRecordWrite("book me a cab to the airport")).toBe(true);
  });

  it("leaves questions and things a text model can honestly answer alone", () => {
    expect(asksForRecordWrite("what time is it?")).toBe(false);
    expect(asksForRecordWrite("show me my tasks")).toBe(false);
    expect(asksForRecordWrite("what's on my calendar tomorrow?")).toBe(false);
    expect(asksForRecordWrite("write me a poem about the sea")).toBe(false);
    expect(asksForRecordWrite("plan my week")).toBe(false);
    expect(asksForRecordWrite("summarise this email")).toBe(false);
    expect(asksForRecordWrite("how do I create a task?")).toBe(false);
  });
});
