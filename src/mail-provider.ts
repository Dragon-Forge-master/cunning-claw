/**
 * Which mailbox the email tools drive.
 *
 * Email was Gmail-only, and a great many Welsh small businesses run on
 * Microsoft 365. Outlook on the web is driven the same way Gmail is — in the
 * claw's own signed-in Chrome, no keys, no app registration — so the five email
 * tools (check_email, read_email, draft_email, send_email, email_action) stay
 * the same five and take the mailbox from here. A parallel set of outlook_*
 * tools was the other road and was not taken: the contracts are the same shape
 * (list, read by index, draft without sending, send behind a card, act on one
 * conversation), and every safety rule is written against these names —
 * routing's UNTRUSTED_TOOLS, the work order's committing list, the injection
 * scanner's tool bait, Learn mode's scenarios. A second set would have had to
 * be added to each, and the one that was missed would be the hole.
 *
 * The operator picks the mailbox once in claw.config.json (`email.provider`);
 * a call may name one (`provider`) for an operator who has both. The model
 * names a provider, never an address: the Outlook URL comes from config and
 * must be an Outlook host.
 *
 * A leaf apart from config: tools.ts, browser.ts, agent.ts, the doctor and the
 * connector guide all read it, and it reads none of them.
 */
import fs from "node:fs";
import path from "node:path";
import { config, DATA_DIR } from "./config.js";

export type MailProvider = "gmail" | "outlook";
export type OutlookFlavour = "work" | "personal";

/**
 * Which named account a choice is, when the operator has more than one.
 * Absent for a claw with one mailbox, which behaves exactly as before.
 */
export type MailAccountTag = {
  /** The name the model passes as `account`: lower-case letters, digits, - and _. */
  account?: string;
  /** The operator's own words for it, shown on every card: "CJVS Bodyshop". */
  accountLabel?: string;
  /**
   * The address the account sends as. For Gmail it is also checked against the
   * open tab before anything is read or sent (gmailAccountMismatch), because
   * Google numbers signed-in accounts by the order they signed in.
   */
  address?: string;
};

export type MailChoice =
  | ({ provider: "gmail"; label: "Gmail"; home: string; userIndex?: number } & MailAccountTag)
  | ({ provider: "outlook"; label: "Outlook"; flavour: OutlookFlavour; home: string } & MailAccountTag);

/** One named mailbox, as the operator writes it. */
export type EmailAccountConfig = {
  provider?: string;
  label?: string;
  /** Gmail: which signed-in Google account, 0 for the first (mail.google.com/mail/u/0/). */
  userIndex?: number;
  /** The account's address. Gmail: strongly advised; the open tab is checked against it. */
  address?: string;
  /** Outlook: "work" or "personal", as email.outlook. */
  flavour?: string;
  outlook?: string;
  outlookUrl?: string;
};

export type EmailConfig = {
  provider?: string;
  outlook?: string;
  outlookUrl?: string;
  /** The account a call gets when it names none. The first account when unset. */
  default?: string;
  accounts?: Record<string, EmailAccountConfig>;
} | undefined;

/**
 * Where the operator's own email set-up lives. Not claw.config.json: that file
 * is tracked, and an update is `git pull`, which refuses to run over a hand
 * edit to a file the pull also changes (the X switch was moved off it for the
 * same reason). data/email.json is the operator's, and writing it asks every
 * time (tools.ts isPolicyFile): which account the claw sends from is not a
 * thing a page it read should be able to change.
 */
export function emailConfigPath(dataDir: string = DATA_DIR): string {
  return path.join(dataDir, "email.json");
}

/**
 * The email set-up in force: data/email.json when it exists, else the
 * `email` block of claw.config.json, as before. Read on each call so a file
 * the operator writes takes effect without a restart (the tool schemas, which
 * are fixed at start, do need one; tools.ts says so).
 */
export function emailConfig(dataDir: string = DATA_DIR, fallback: EmailConfig = config.email): EmailConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(emailConfigPath(dataDir), "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** Where each flavour's mailbox lives. Folders hang off these (src/outlook.ts). */
export const OUTLOOK_HOMES: Record<OutlookFlavour, string> = {
  work: "https://outlook.office.com/mail/",
  personal: "https://outlook.live.com/mail/0/",
};

export const GMAIL_HOME = "https://mail.google.com/mail/u/0/#inbox";

/**
 * Hosts Outlook on the web is served from. outlook.office365.com is the older
 * Microsoft 365 address and outlook.cloud.microsoft the newer one; both
 * redirect into the same app, so a configured URL on either is accepted.
 */
export const OUTLOOK_HOSTS = [
  "outlook.office.com",
  "outlook.office365.com",
  "outlook.cloud.microsoft",
  "outlook.live.com",
];

function outlookHome(cfg: { outlook?: string; outlookUrl?: string }): { ok: true; home: string; flavour: OutlookFlavour } | { ok: false; message: string } {
  const flavourRaw = String(cfg.outlook ?? "work").trim().toLowerCase();
  const flavour: OutlookFlavour | null =
    flavourRaw === "work" || flavourRaw === "business" || flavourRaw === "microsoft365" || flavourRaw === "m365" ? "work"
      : flavourRaw === "personal" || flavourRaw === "home" || flavourRaw === "hotmail" || flavourRaw === "outlook.com" ? "personal"
        : null;
  if (!flavour) {
    return {
      ok: false,
      message: `email.outlook is "${cfg.outlook}" in claw.config.json — use "work" (Microsoft 365, outlook.office.com) or "personal" (Outlook.com / Hotmail, outlook.live.com).`,
    };
  }
  if (cfg.outlookUrl) {
    let u: URL;
    try {
      u = new URL(String(cfg.outlookUrl));
    } catch {
      return { ok: false, message: `email.outlookUrl "${cfg.outlookUrl}" is not a URL. Remove it, or give the mailbox address, e.g. ${OUTLOOK_HOMES.work}` };
    }
    if (u.protocol !== "https:" || !OUTLOOK_HOSTS.includes(u.hostname.toLowerCase())) {
      return {
        ok: false,
        message: `email.outlookUrl must be https on an Outlook host (${OUTLOOK_HOSTS.join(", ")}); "${u.hostname}" is not one. The email tools only ever open Outlook itself.`,
      };
    }
    const href = u.origin + (u.pathname.endsWith("/") ? u.pathname : u.pathname + "/");
    return { ok: true, home: href, flavour: u.hostname === "outlook.live.com" ? "personal" : "work" };
  }
  return { ok: true, home: OUTLOOK_HOMES[flavour], flavour };
}

function providerWord(raw: string): MailProvider | null {
  const r = raw.trim().toLowerCase();
  if (r === "gmail" || r === "google") return "gmail";
  if (r === "outlook" || r === "microsoft" || r === "office365" || r === "microsoft365" || r === "hotmail") return "outlook";
  return null;
}

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ADDRESS = /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;

export type MailAccount = MailChoice & Required<Pick<MailAccountTag, "account" | "accountLabel">>;

/**
 * The named accounts, checked as a set: every name usable as `account`, every
 * provider known, no two Gmail accounts on one user index, no two Outlook
 * accounts on one host (one browser cannot be signed in to both, so the
 * second would silently be the first). An empty list means one mailbox, the
 * old way. Any fault refuses the lot with the fix, never a guess.
 */
export function mailAccounts(cfg: EmailConfig = emailConfig()): { ok: true; accounts: MailAccount[]; defaultName?: string } | { ok: false; message: string } {
  const raw = cfg?.accounts;
  if (!raw || typeof raw !== "object" || !Object.keys(raw).length) return { ok: true, accounts: [] };
  const accounts: MailAccount[] = [];
  const gmailIndex = new Map<number, string>();
  const outlookHost = new Map<string, string>();
  for (const [nameRaw, a] of Object.entries(raw)) {
    const name = nameRaw.trim().toLowerCase();
    const where = `email account "${nameRaw}"`;
    if (!ACCOUNT_NAME.test(name)) return { ok: false, message: `${where}: a name is up to 32 lower-case letters, digits, - and _, such as "cjvs" or "forge".` };
    const provider = providerWord(String(a?.provider ?? ""));
    if (!provider) return { ok: false, message: `${where}: provider is "${a?.provider ?? ""}". Use "gmail" or "outlook".` };
    const accountLabel = String(a?.label ?? "").replace(/[\r\n]/g, " ").trim().slice(0, 60) || name;
    let address: string | undefined;
    if (a?.address !== undefined && a?.address !== "") {
      address = String(a.address).trim().toLowerCase();
      if (!ADDRESS.test(address)) return { ok: false, message: `${where}: address "${a.address}" is not an email address.` };
    }
    if (provider === "gmail") {
      const userIndex = a?.userIndex === undefined ? 0 : Number(a.userIndex);
      if (!Number.isInteger(userIndex) || userIndex < 0 || userIndex > 9) {
        return { ok: false, message: `${where}: userIndex is ${a?.userIndex}. It is 0 for the first Google account signed in to the claw's Chrome, 1 for the second, and so on.` };
      }
      const clash = gmailIndex.get(userIndex);
      if (clash) return { ok: false, message: `${where} and "${clash}" both say Gmail userIndex ${userIndex}: they would be the same mailbox.` };
      gmailIndex.set(userIndex, name);
      accounts.push({ provider: "gmail", label: "Gmail", home: `https://mail.google.com/mail/u/${userIndex}/#inbox`, userIndex, account: name, accountLabel, address });
    } else {
      const home = outlookHome({ outlook: a?.flavour ?? a?.outlook, outlookUrl: a?.outlookUrl });
      if (!home.ok) return { ok: false, message: `${where}: ${home.message}` };
      const host = new URL(home.home).hostname;
      const clash = outlookHost.get(host);
      if (clash) return { ok: false, message: `${where} and "${clash}" are both Outlook on ${host}. One browser holds one sign-in per Outlook site, so the second would read the first's mail. Keep one of them.` };
      outlookHost.set(host, name);
      accounts.push({ provider: "outlook", label: "Outlook", flavour: home.flavour, home: home.home, account: name, accountLabel, address });
    }
  }
  const named = cfg?.default === undefined || cfg?.default === "" ? undefined : String(cfg.default).trim().toLowerCase();
  if (named && !accounts.some((a) => a.account === named)) {
    return { ok: false, message: `email default is "${cfg?.default}", which is not one of the accounts (${accounts.map((a) => a.account).join(", ")}).` };
  }
  return { ok: true, accounts, defaultName: named ?? accounts[0].account };
}

/** "cjvs (CJVS Bodyshop, Gmail), forge (Dragon Forge M365, Outlook)": for errors, the doctor and the prompt. */
export function listAccounts(accounts: MailAccount[]): string {
  return accounts.map((a) => `${a.account} (${a.accountLabel}, ${a.label})`).join(", ");
}

/**
 * The mailbox for this call. With named accounts: the call's `account`, else
 * the default account (of the asked-for provider, if the call names one).
 * Without: the call's own `provider` if it names one, else the config's, else
 * Gmail, exactly as before. A value it does not know is refused with the fix,
 * never quietly read as another — an operator who typed "outlok", or a model
 * that names an account that is not there, must not find a different
 * mailbox answering instead.
 */
export function resolveMailProvider(
  arg?: unknown,
  cfg: EmailConfig = emailConfig(),
  account?: unknown,
): { ok: true; choice: MailChoice } | { ok: false; message: string } {
  const fromCall = arg === undefined || arg === null || arg === "" ? "" : String(arg).trim().toLowerCase();
  const wantAccount = account === undefined || account === null || account === "" ? "" : String(account).trim().toLowerCase();
  const set = mailAccounts(cfg);
  if (!set.ok) return set;
  if (set.accounts.length) {
    const asked = fromCall ? providerWord(fromCall) : null;
    if (fromCall && !asked) return { ok: false, message: `provider is "${fromCall}". Use "gmail" or "outlook", or name an account: ${listAccounts(set.accounts)}.` };
    if (wantAccount) {
      const hit = set.accounts.find((a) => a.account === wantAccount);
      if (!hit) return { ok: false, message: `There is no email account called "${wantAccount}". The accounts are: ${listAccounts(set.accounts)}. Nothing was done.` };
      if (asked && asked !== hit.provider) return { ok: false, message: `Account "${hit.account}" is ${hit.label}, not ${asked === "gmail" ? "Gmail" : "Outlook"}. Name the account alone. Nothing was done.` };
      return { ok: true, choice: hit };
    }
    const def = set.accounts.find((a) => a.account === set.defaultName)!;
    if (!asked || asked === def.provider) return { ok: true, choice: def };
    const other = set.accounts.find((a) => a.provider === asked);
    if (!other) return { ok: false, message: `No ${asked === "gmail" ? "Gmail" : "Outlook"} account is set up. The accounts are: ${listAccounts(set.accounts)}.` };
    return { ok: true, choice: other };
  }
  if (wantAccount) return { ok: false, message: `There are no named email accounts, so "${wantAccount}" means nothing. Leave account out. Nothing was done.` };
  const fromConfig = String(cfg?.provider ?? "").trim().toLowerCase();
  const raw = fromCall || fromConfig || "gmail";
  const where = fromCall ? "provider" : "email.provider in claw.config.json";
  if (raw === "gmail" || raw === "google") {
    return { ok: true, choice: { provider: "gmail", label: "Gmail", home: GMAIL_HOME } };
  }
  if (raw === "outlook" || raw === "microsoft" || raw === "office365" || raw === "microsoft365" || raw === "hotmail") {
    const home = outlookHome(cfg ?? {});
    if (!home.ok) return home;
    return { ok: true, choice: { provider: "outlook", label: "Outlook", flavour: home.flavour, home: home.home } };
  }
  return { ok: false, message: `${where} is "${raw}". Use "gmail" or "outlook".` };
}

/**
 * Who a card says the message is from: nothing for a claw with one mailbox
 * and Gmail (as it always read), the mailbox for Outlook, and the account's
 * own name and address when there are several. Every send and every mailbox
 * action shows it: the same card for the wrong account is the wrong card.
 */
export function mailboxFrom(choice: MailChoice): string {
  if (choice.accountLabel) return `${choice.accountLabel}${choice.address ? ` <${choice.address}>` : ""} (${choice.label})`;
  return choice.provider === "gmail" ? "" : choice.label;
}

/** One line for the doctor, the prompt and the connector guide. Non-volatile. */
export function describeMailChoice(choice: MailChoice): string {
  if (choice.accountLabel) {
    const where = choice.provider === "gmail" ? `Gmail account ${choice.userIndex ?? 0} in the claw's Chrome` : `Outlook on ${new URL(choice.home).host}`;
    return `${choice.account}: ${choice.accountLabel}${choice.address ? ` <${choice.address}>` : ""}, ${where}`;
  }
  if (choice.provider === "gmail") return "Gmail (mail.google.com)";
  const host = new URL(choice.home).host;
  return `Outlook on the web — ${choice.flavour === "work" ? "work or school, Microsoft 365" : "personal, Outlook.com / Hotmail"} (${host})`;
}

// ---------------------------------------------------------------------------
// email_action across the two mailboxes
// ---------------------------------------------------------------------------

/** Every name the email_action schema accepts. Gmail's own, then the Outlook words. */
export const EMAIL_ACTION_NAMES = [
  "archive", "star", "unstar", "read", "unread", "back", "spam", "trash", "select", "expand",
  "flag", "unflag", "delete",
] as const;

export const OUTLOOK_ACTION_NAMES = ["archive", "read", "unread", "flag", "unflag", "delete"] as const;
export type OutlookAction = (typeof OUTLOOK_ACTION_NAMES)[number];

/**
 * The same intent in each mailbox's own word. Gmail stars and trashes, Outlook
 * flags and deletes (to Deleted Items); either word works on either mailbox so
 * the model does not have to remember which one it is talking to.
 */
export function normaliseEmailAction(
  provider: MailProvider,
  action: string,
): { ok: true; action: string } | { ok: false; message: string } {
  const a = String(action ?? "").trim().toLowerCase();
  if (provider === "gmail") {
    const mapped = a === "flag" ? "star" : a === "unflag" ? "unstar" : a === "delete" ? "trash" : a;
    return { ok: true, action: mapped };
  }
  const mapped = a === "star" ? "flag" : a === "unstar" ? "unflag" : a === "trash" ? "delete" : a;
  if ((OUTLOOK_ACTION_NAMES as readonly string[]).includes(mapped)) return { ok: true, action: mapped };
  return {
    ok: false,
    message:
      `Outlook does not take "${a}" from email_action. It takes: ${OUTLOOK_ACTION_NAMES.join(", ")} ` +
      "(star/unstar mean flag/unflag, trash means delete to Deleted Items). Nothing was done.",
  };
}

/**
 * Which actions stop for a card. Gmail's spam and trash always have; Outlook's
 * delete moves to Deleted Items, which is the same act as Gmail's trash and
 * asks the same way. Checked after normalising, so "delete" on Gmail is trash
 * and asks, and "trash" on Outlook is delete and asks.
 */
export function emailActionAsks(provider: MailProvider, normalised: string): boolean {
  if (provider === "gmail") return normalised === "spam" || normalised === "trash";
  return normalised === "delete";
}

// ---------------------------------------------------------------------------
// check_email's view across the two mailboxes
// ---------------------------------------------------------------------------

export const EMAIL_VIEW_NAMES = [
  "inbox", "sent", "drafts", "starred", "snoozed", "spam", "all", "important",
  "junk", "deleted", "archive", "flagged",
] as const;

/**
 * A view in Gmail's own vocabulary, for the Outlook-only names. Gmail's
 * existing names pass through to parseGmailView exactly as before; the new
 * ones become the Gmail view or search that means the same.
 */
export function gmailViewFor(view?: string): { view?: string; query?: string } {
  const v = String(view ?? "").trim().toLowerCase();
  if (v === "junk") return { view: "spam" };
  if (v === "flagged") return { view: "starred" };
  if (v === "archive") return { view: "all" };
  if (v === "deleted") return { query: "in:trash" };
  return { view };
}
