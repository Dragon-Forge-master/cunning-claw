import assert from "node:assert/strict";
import test from "node:test";
import {
  expandGmailQuery,
  formatGmailList,
  formatGmailThread,
  gmailListUrl,
  gmailAccountMismatch,
  isGmailAccountUrl,
  parseGmailView,
  shouldSweepUnread,
  isGmailMailboxUrl,
  isGoogleAuthUrl,
  isGmailRelatedUrl,
  formatGmailOpenFailure,
  GMAIL_ACTIONS,
  GMAIL_LIST_JS,
  GMAIL_THREAD_JS,
  GMAIL_DRAFT_JS,
  type GmailList,
} from "./gmail.js";
import { toolDefinitions } from "./tools.js";

test("spoken phrases become Gmail operators; real operators pass through", () => {
  assert.equal(expandGmailQuery("unread"), "is:unread");
  assert.equal(expandGmailQuery("today"), "newer_than:1d");
  assert.equal(expandGmailQuery("promotions"), "category:promotions");
  assert.equal(expandGmailQuery("newsletters"), "category:promotions");
  assert.equal(expandGmailQuery("receipts"), "category:purchases");
  assert.equal(expandGmailQuery("from:hsbc.co.uk"), "from:hsbc.co.uk");
  assert.equal(expandGmailQuery("is:unread from:bank"), "is:unread from:bank");
  assert.equal(expandGmailQuery("quote for the Golf"), "quote for the Golf");
  assert.equal(expandGmailQuery(""), "");
});

test("a leading spoken phrase expands and the rest of the query is kept", () => {
  assert.equal(expandGmailQuery("unread from dave"), "is:unread from dave");
  assert.equal(expandGmailQuery("unread from:bank"), "is:unread from:bank");
  assert.equal(expandGmailQuery("today subject:mot"), "newer_than:1d subject:mot");
});

test("Gmail-related URLs include the account picker, not just mail.google.com", () => {
  assert.equal(isGmailMailboxUrl("https://mail.google.com/mail/u/0/#inbox"), true);
  assert.equal(isGoogleAuthUrl("https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn"), true);
  assert.equal(isGmailRelatedUrl("https://accounts.google.com/ServiceLogin?service=mail"), true);
  assert.equal(isGmailMailboxUrl("https://accounts.google.com/ServiceLogin"), false);
  assert.equal(isGmailRelatedUrl("https://news.ycombinator.com"), false);
  const msg = formatGmailOpenFailure({
    profileDir: "/home/owner/.config/cunningclaw/chrome-profile",
    tabs: [{ title: "New Tab", url: "chrome://newtab" }],
  });
  assert.match(msg, /everyday Chrome/);
  assert.match(msg, /cunningclaw\/chrome-profile/);
  assert.match(msg, /New Tab/);
});

test("list URLs use the hash search API, not a CSS scrape", () => {
  assert.equal(gmailListUrl(), "https://mail.google.com/mail/u/0/#inbox");
  assert.equal(gmailListUrl(undefined, "sent"), "https://mail.google.com/mail/u/0/#sent");
  assert.equal(gmailListUrl(undefined, "not-a-view" as never), "https://mail.google.com/mail/u/0/#inbox");
  assert.equal(parseGmailView("DRAFTS"), "drafts");
  assert.equal(parseGmailView("nope"), "inbox");
  assert.match(gmailListUrl("unread"), /#search\/is%3Aunread$/);
  assert.match(gmailListUrl("from:a@b.c"), /#search\/from%3Aa%40b.c/);
});

test("a title unread count bigger than the visible list is called out as hidden tabs", () => {
  const data: GmailList = {
    ready: true,
    url: "https://mail.google.com/mail/u/0/#inbox",
    unreadFromTitle: 12,
    tabs: [
      { label: "Primary 3 unread", selected: true },
      { label: "Promotions 9 unread", selected: false },
    ],
    messages: [
      { unread: true, starred: false, attached: false, sender: "Abi", subject: "Hello", snippet: "hi", date: "4:01" },
      { unread: false, starred: true, attached: true, sender: "DVLA", subject: "Tax", snippet: "due", date: "Mon" },
    ],
  };
  const text = formatGmailList(data, "Gmail inbox");
  assert.match(text, /TITLE_UNREAD: 12/);
  assert.match(text, /\*Primary 3 unread/);
  assert.match(text, /Promotions 9 unread/);
  assert.match(text, /probably in Promotions/);
  assert.match(text, /\[0\] UNREAD/);
  assert.match(text, /\[1\] STAR FILE/);
  assert.match(text, /Abi/);
  assert.equal(shouldSweepUnread(data), true);
  assert.equal(shouldSweepUnread(data, "is:unread"), false, "already searching — do not loop");
  assert.equal(shouldSweepUnread(data, undefined, "sent"), false);
});

test("Primary with a quiet title does not trigger a second unread pass", () => {
  const data: GmailList = {
    ready: true,
    url: "https://mail.google.com/mail/u/0/#inbox",
    unreadFromTitle: 1,
    tabs: [{ label: "Primary 1 unread", selected: true }],
    messages: [
      { unread: true, starred: false, attached: false, sender: "Abi", subject: "Hello", snippet: "hi", date: "4:01" },
    ],
  };
  assert.equal(shouldSweepUnread(data), false);
});

test("an unselected tab advertising unread is enough to sweep", () => {
  const data: GmailList = {
    ready: true,
    url: "https://mail.google.com/mail/u/0/#inbox",
    unreadFromTitle: null,
    tabs: [
      { label: "Primary", selected: true },
      { label: "Updates 4 unread", selected: false },
    ],
    messages: [],
  };
  assert.equal(shouldSweepUnread(data), true);
});

test("a thread formats every message, not just the last body", () => {
  const text = formatGmailThread({
    ok: true,
    subj: "Re: Quote",
    messages: [
      { from: "a@x", fromName: "Ann", date: "Mon", text: "Can you quote the Golf?" },
      { from: "sam@y", fromName: "Sam", date: "Tue", text: "Yes — sending today." },
    ],
  });
  assert.match(text, /2 message\(s\) in thread/);
  assert.match(text, /--- message 0 ---/);
  assert.match(text, /--- message 1 ---/);
  assert.match(text, /Can you quote the Golf/);
  assert.match(text, /sending today/);
});

test("page scripts are plain JS — TypeScript casts in a string would throw in Chrome", () => {
  for (const src of [GMAIL_LIST_JS, GMAIL_THREAD_JS, GMAIL_DRAFT_JS]) {
    assert.doesNotMatch(src, /\sas\s+[A-Z]/);
  }
});

test("the compose preview keeps the end of a long body, where a newsletter's unsubscribe line is", () => {
  // The consent guard reads send_email's body from this preview. Cut at the
  // first 4000 characters, a long newsletter lost its footer and a lawful send
  // was refused for having no way out.
  const body = "Winter news. ".repeat(500) + "\nUnsubscribe: reply STOP";
  const field = (value: string) => ({ value });
  const box = {
    querySelectorAll: () => [],
    querySelector: (sel: string) =>
      sel.includes('name="to"') ? field("ann@example.com")
        : sel.includes("subjectbox") ? field("News")
          : sel.includes("Message Body") ? { innerText: body } : null,
  };
  const document = { querySelector: () => box, querySelectorAll: () => [box] };
  const out = new Function("document", `return ${GMAIL_DRAFT_JS}`)(document) as { body: string; to: string; composes: number };
  assert.equal(out.composes, 1, "one message being written");
  assert.equal(out.to, "ann@example.com");
  assert.ok(out.body.length < 4100);
  assert.match(out.body, /Unsubscribe: reply STOP$/);
  assert.match(out.body, /^Winter news\./);
});

test("gmail tools are on the roster, including draft and send", () => {
  const names = toolDefinitions.map((t) => t.name);
  for (const n of ["check_email", "read_email", "draft_email", "send_email", "email_action", "list_repos"]) {
    assert.ok(names.includes(n), n);
  }
  const send = toolDefinitions.find((t) => t.name === "send_email");
  assert.match(String(send?.description), /asks the operator first|Always asks/i);
  const action = toolDefinitions.find((t) => t.name === "email_action");
  const schema = action?.input_schema as { properties?: { action?: { enum?: string[] } } };
  for (const a of GMAIL_ACTIONS) {
    assert.ok(schema.properties?.action?.enum?.includes(a), a);
  }
});

test("gmail: a named account's lists and searches go to its own signed-in user, and only its own tab is it", () => {
  // One mailbox, as it always was: user 0.
  assert.equal(gmailListUrl(undefined, "inbox"), "https://mail.google.com/mail/u/0/#inbox");
  assert.equal(gmailListUrl("from:dave", "inbox", 1), "https://mail.google.com/mail/u/1/#search/from%3Adave");
  assert.equal(gmailListUrl(undefined, "sent", 2), "https://mail.google.com/mail/u/2/#sent");
  // Nonsense indexes fall back to the first account rather than building a strange address.
  assert.equal(gmailListUrl(undefined, "inbox", 42), "https://mail.google.com/mail/u/0/#inbox");
  assert.equal(gmailListUrl(undefined, "inbox", -1), "https://mail.google.com/mail/u/0/#inbox");
  // Which tab belongs to which account.
  assert.equal(isGmailAccountUrl("https://mail.google.com/mail/u/1/#inbox", 1), true);
  assert.equal(isGmailAccountUrl("https://mail.google.com/mail/u/1/#inbox", 0), false, "account 1's tab is not account 0");
  assert.equal(isGmailAccountUrl("https://mail.google.com/mail/u/10/#inbox", 1), false, "u/10 is not u/1");
  assert.equal(isGmailAccountUrl("https://mail.google.com/mail/#inbox", 0), true, "a bare /mail/ is the first account");
  assert.equal(isGmailAccountUrl("https://mail.google.com/mail/#inbox", 1), false);
  assert.equal(isGmailAccountUrl("https://accounts.google.com/signin", 0), false);
  assert.equal(isGmailAccountUrl("https://mail.evil.example/mail/u/0/", 0), false);
});

test("gmail: the open tab must be signed in as the account's address before anything is read or sent", () => {
  assert.equal(gmailAccountMismatch("Inbox (3) - chris@cjvs.co.uk - CJVS Mail", "chris@cjvs.co.uk"), "match");
  assert.equal(gmailAccountMismatch("Inbox (3) - Chris@CJVS.co.uk - Gmail", "chris@cjvs.co.uk"), "match", "case does not matter");
  // Google renumbered the accounts: user 1 is now someone else.
  assert.equal(gmailAccountMismatch("Inbox (12) - personal.chris@gmail.com - Gmail", "chris@cjvs.co.uk"), "mismatch");
  // An address that merely contains the wanted one is not it.
  assert.equal(gmailAccountMismatch("Inbox - xchris@cjvs.co.uk - Gmail", "chris@cjvs.co.uk"), "mismatch");
  // Still loading, or a sign-in page: cannot tell, so the caller waits and then refuses.
  assert.equal(gmailAccountMismatch("Gmail", "chris@cjvs.co.uk"), "unknown");
  assert.equal(gmailAccountMismatch("", "chris@cjvs.co.uk"), "unknown");
});
