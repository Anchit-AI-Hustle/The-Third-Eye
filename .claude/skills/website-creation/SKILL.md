---
name: website-creation
description: The starting point for any website work in this repo. Use whenever the user asks to create, build, design, redesign or restyle a website, landing page, homepage, microsite, storefront, portfolio, pitch page or web app screen, or asks for design references. Finds real design references with the Taste Engine first, builds from them inside this repo's own design rules, then checks the page in a browser.
---

# Website creation with Taste

Design from real, well-made references instead of from habit. Taste (the `taste-engine` MCP server, https://mcp.tastelabs.com/mcp) searches a library of good websites, graphics, slides and app flows. This skill says when to use it here and which rules win.

## 1. Check the connection

Look for the `taste-engine` tools (`search`, `extract_website`, `get_extraction`), loading them if they are deferred.

If they are missing or ask for sign-in, tell the user in one line and carry on with step 3 using this repo's design rules. Never say a page is based on Taste references when no search ran. How to connect:

- Claude Code in a terminal: this repo's `.mcp.json` already lists the server. Run `/mcp`, choose `taste-engine`, sign in.
- Claude Code on the web or in the app: add `https://mcp.tastelabs.com/mcp` as a custom connector in the claude.ai connector settings, sign in, then start a new session.
- Codex: `codex mcp add taste-engine --url https://mcp.tastelabs.com/mcp`

Do not register a trial account or create an API key yourself. The account is the user's.

## 2. Pick the route

| The request | Use |
| --- | --- |
| Only references or inspiration | `taste-search` |
| A new site, page or app screen, or a redesign with a new direction | `taste-director` (it reads `taste-search`) |
| A page that must match a site the user names, or this repo's live site | `brand-adherence` |
| One section, a copy change or a bug fix on an existing page | No Taste. Use the `new-section` skill if this repo has it, else follow the page's own design |

For a new site with no reference named, show three references with links and one line on what is good about each. If the user is there to choose, let them pick. If not, choose the best fit, say why, and continue.

## 3. Rules that win over the Taste skills

1. **This repo's design system comes first.** Read `CLAUDE.md`, `AGENTS.md`, `DESIGN.md` and the existing CSS tokens. If the product already has colours, type or a logo, they are the client's identity: take only layout and composition from the reference. References set colour and type only for a brand that has none.
2. **Searches only by default.** A search costs 1 credit. An extraction costs 20, a brand check 10 (fast) or 30 (full). A free account starts with 200. Run an extraction or a brand check only after the user says yes to that cost. Without one, sample colours from the reference image and compare open fonts by eye, as the playbook's fallback describes. For `brand-adherence`, ask first, because it cannot work without an extraction.
3. **Inspired by, never a copy.** Never take a reference's name, logo, words, photos, customer list, numbers or claims. Every fact on the page comes from the user or this repo.
4. **Nothing private leaves.** Do not send private URLs, customer data or unreleased content to Taste. Open its preview tunnel (`tunnel.tasting.dev`) only after the user approves the exact folder and port.
5. **Working files stay out of the product.** Keep `moodboard.html`, `references.html` and `research/` outside any folder that is deployed, and do not commit them unless the user asks.
6. **Keep the repo's stack.** The playbooks write plain `index.html` and `style.css`. Here, build in the framework and file layout this repo already uses.

## 4. Look at the page before saying it is done

Open the page in a browser at 390, 820 and 1440 px wide, take full-page screenshots and look at them. Fix anything cut off, overlapping, scrolling sideways or unreadable, then look again until it is clean. This replaces the playbooks' limit of one correction pass. Check that the console has no errors, and run this repo's own tests and launch checklist if it has them.

## 5. Report

Give the user the page, the references used with links, what was taken from each, credits spent if known, and anything not checked.

---

The three Taste skills beside this one are copied unchanged from https://github.com/Taste-AI/skills (MIT, commit 2e76586, 21 Dec 2026). To update them: `npx skills add Taste-AI/skills`. Prices were read on 23 Dec 2026 at https://docs.tastelabs.com.
