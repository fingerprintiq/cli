import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { version as VERSION } from "../package.json";

const DEFAULT_API = "https://fingerprintiq.com";
const DEFAULT_API_TIMEOUT_MS = 10_000;
const SECRET_KEY_VAR = "FINGERPRINTIQ_SECRET_KEY";
const PUBLIC_KEY_VAR = "FINGERPRINTIQ_PUBLIC_KEY";
/** The name before 0.3. Still read, no longer written. */
const OLD_SECRET_KEY_VAR = "FINGERPRINTIQ_API_KEY";

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

function color(str: string, code: string): string {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return str;
  return `${code}${str}${c.reset}`;
}

interface Config {
  apiKey?: string;
  /** For browser code. A login returns it once, next to the secret key. */
  publicKey?: string;
  apiUrl?: string;
  keyPrefix?: string;
}

function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? path.join(xdg, "fingerprintiq") : path.join(os.homedir(), ".config", "fingerprintiq");
}

function configPath(): string {
  return path.join(configDir(), "config.json");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === code;
}

function readConfig(): Config {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath(), "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return {};
    throw error;
  }

  try {
    return JSON.parse(raw) as Config;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid FingerprintIQ config at ${configPath()}: ${error.message}`);
    }
    throw error;
  }
}

function readTextFileIfExists(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return "";
    throw error;
  }
}

function deleteFileIfExists(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function parseJsonResponse<T>(response: Response, context: string): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${context} returned invalid JSON: ${error.message}`);
    }
    throw error;
  }
}

async function readResponseText(response: Response): Promise<string> {
  const text = await response.text();
  return text.trim() || response.statusText || "empty response body";
}

async function printUnexpectedResponse(response: Response, context: string): Promise<void> {
  const text = await readResponseText(response);
  console.error(color(`${context} failed with HTTP ${response.status}: ${text}`, c.red));
}

interface LoginPollBody {
  status: "pending" | "authorized";
  api_key?: string;
  public_key?: string;
}

function validateLoginPollBody(body: unknown): LoginPollBody {
  if (!body || typeof body !== "object") {
    throw new Error("Login poll response was not a JSON object.");
  }
  const status = (body as { status?: unknown }).status;
  if (status !== "pending" && status !== "authorized") {
    throw new Error("Login poll response did not include a valid status.");
  }
  const apiKey = (body as { api_key?: unknown }).api_key;
  if (apiKey !== undefined && typeof apiKey !== "string") {
    throw new Error("Login poll response included a non-string api_key.");
  }
  if (status === "authorized" && !apiKey) {
    throw new Error("Login poll response was authorized without an api_key.");
  }
  const publicKey = (body as { public_key?: unknown }).public_key;
  return { status, api_key: apiKey, public_key: typeof publicKey === "string" ? publicKey : undefined };
}

function handleFatalCliError(error: unknown): number {
  console.error(color(error instanceof Error ? error.message : String(error), c.red));
  return 1;
}

function writeConfig(cfg: Config): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
  // `mode` only applies to a new file.
  fs.chmodSync(configPath(), 0o600);
}

function saveKeys(apiKey: string, publicKey?: string): Config {
  const cfg: Config = { ...readConfig(), apiKey, publicKey, keyPrefix: apiKey.slice(0, 16) };
  writeConfig(cfg);
  return cfg;
}

function isPublicKey(key: string): boolean {
  return /^fiq_(live|test)_/.test(key);
}

function deleteConfig(): boolean {
  return deleteFileIfExists(configPath());
}

function apiUrl(): string {
  return process.env.FINGERPRINTIQ_API_URL || readConfig().apiUrl || DEFAULT_API;
}

/** The variable that holds the key, if one does. */
function keyVar(): string | undefined {
  return [SECRET_KEY_VAR, OLD_SECRET_KEY_VAR].find((name) => process.env[name]);
}

function getApiKey(): string | null {
  const name = keyVar();
  return (name ? process.env[name] : readConfig().apiKey) || null;
}

/**
 * For "does my key work?": the key of the environment, then of this folder, where
 * init writes it, then of the login. init itself starts from the login.
 */
function getKeyToCheck(): { key: string; source: string } | null {
  const name = keyVar();
  if (name) return { key: process.env[name]!, source: `${name} env var` };
  for (const file of [".env.local", ".env"]) {
    const text = readTextFileIfExists(path.resolve(process.cwd(), file));
    for (const wanted of [SECRET_KEY_VAR, OLD_SECRET_KEY_VAR]) {
      const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${wanted}[ \\t]*=[ \\t]*["']?([\\w-]+)`, "m").exec(text);
      if (line) return { key: line[1]!, source: `${file} in this folder` };
    }
  }
  const { apiKey } = readConfig();
  return apiKey ? { key: apiKey, source: `config (${configPath()})` } : null;
}

async function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_API_TIMEOUT_MS);

  try {
    return await fetch(`${apiUrl()}${pathname}`, {
      ...init,
      signal: init.signal ?? controller.signal,
    });
  } catch (error) {
    const reason = controller.signal.aborted
      ? `no answer within ${DEFAULT_API_TIMEOUT_MS / 1000} seconds`
      : error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
    throw new Error(`Could not reach ${apiUrl()}: ${reason}`);
  } finally {
    clearTimeout(timeoutId);
  }
}

const SWITCHES = new Set(["no-open", "help", "version"]);

function parseFlags(argv: string[]): { args: string[]; flags: Record<string, string | boolean> } {
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq >= 0) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("-") && !SWITCHES.has(tok.slice(2))) {
          flags[tok.slice(2)] = next;
          i++;
        } else {
          flags[tok.slice(2)] = true;
        }
      }
    } else if (tok.startsWith("-")) {
      flags[tok.slice(1)] = true;
    } else {
      args.push(tok);
    }
  }
  return { args, flags };
}

/** The value of a flag that needs one, or undefined if the flag is absent. */
function valueFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`--${name} needs a value.`);
  return value.trim();
}

function printHelp(): void {
  const lines = [
    `${color("FingerprintIQ CLI", c.bold)} ${color(`v${VERSION}`, c.dim)}`,
    "",
    `${color("Usage:", c.bold)} fingerprintiq <command> [options]`,
    "",
    `${color("Commands:", c.bold)}`,
    `  login              Authorize via browser, save API keys`,
    `                     (use --api-key <KEY> to skip the browser)`,
    `  logout             Remove saved keys`,
    `  whoami             Show the current key and its project`,
    `  init               Write your keys into .env (or --file <path>)`,
    `                     (--project "My shop" --domain shop.example makes a project for it)`,
    `  ping [visitor]     Check the API and your key; with a visitor ID, fetch it`,
    `  keys               Open the API keys page`,
    `  open [page]        Open dashboard, docs, or a specific page in browser`,
    `  version            Print CLI version`,
    `  help               Show this help`,
    "",
    `${color("Environment:", c.bold)}`,
    `  ${SECRET_KEY_VAR}  Override saved key`,
    `  FINGERPRINTIQ_API_URL     Override API base (default: ${DEFAULT_API})`,
    `  XDG_CONFIG_HOME           Override config location (default: ~/.config)`,
    "",
    `${color("Docs:", c.bold)} https://docs.fingerprintiq.com`,
  ];
  console.log(lines.join("\n"));
}

function maskKey(key: string): string {
  if (key.length <= 16) return key;
  return `${key.slice(0, 16)}…${key.slice(-4)}`;
}

async function cmdLogin(flags: Record<string, string | boolean>): Promise<number> {
  // Fallback path: user provides an API key directly (CI, scripted installs,
  // or anyone who minted a key in the dashboard). Skip the device-code flow
  // entirely.
  const pastedKey = valueFlag(flags, "api-key");
  if (pastedKey) {
    if (!/^fiq_(secret|live|test)_/.test(pastedKey)) {
      console.error(color("API keys start with fiq_secret_, fiq_live_ or fiq_test_.", c.red));
      return 1;
    }
    const cfg = saveKeys(pastedKey);
    console.log(color(`✓ Saved key ${cfg.keyPrefix} to ${configPath()}`, c.green));
    if (isPublicKey(pastedKey)) {
      console.log(color("This is a public key: it can send data but not read visitors.", c.dim));
    }
    return 0;
  }

  const keys = await authorize(flags);
  if (!keys) return 1;
  const cfg = saveKeys(keys.apiKey, keys.publicKey);
  console.log(color(`✓ Authorized. Key ${cfg.keyPrefix} saved to ${configPath()}`, c.green));
  console.log("");
  console.log(color("Tip:", c.dim) + " run `fingerprintiq init` to write your keys to .env in this directory.");
  return 0;
}

interface Keys {
  apiKey: string;
  publicKey?: string;
}

/** Asks for keys, and waits until somebody confirms in the browser. Prints why, if there are none. */
async function authorize(flags: Record<string, string | boolean>): Promise<Keys | null> {
  const opensBrowser = flags["no-open"] !== true && hasScreen();
  const domains = valueFlag(flags, "domain")?.split(",").map((domain) => domain.trim()).filter(Boolean);
  const startRes = await api("/api/cli/device-code", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: valueFlag(flags, "client-name") ?? "fingerprintiq-cli",
      project_name: valueFlag(flags, "project"),
      domains,
    }),
  });
  if (!startRes.ok) {
    await printUnexpectedResponse(startRes, "Login");
    return null;
  }
  const grant = (await startRes.json()) as {
    device_code: string;
    user_code: string;
    verification_url: string;
    expires_in: number;
    interval: number;
  };

  console.log("");
  console.log(`Open this URL in your browser to authorize:`);
  console.log(`  ${color(grant.verification_url, c.cyan)}`);
  console.log("");
  console.log(`Verification code: ${color(grant.user_code, c.bold)}`);
  console.log("");

  if (opensBrowser) openInBrowser(grant.verification_url);
  else console.log(color("No browser opens from here, so open the address yourself.", c.dim));

  process.stdout.write(color("Waiting for authorization", c.dim));
  const start = Date.now();
  const timeoutMs = grant.expires_in * 1000;
  const intervalMs = Math.max(grant.interval, 1) * 1000;

  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, intervalMs));
    process.stdout.write(color(".", c.dim));
    let pollRes: Response;
    try {
      pollRes = await api("/api/cli/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: grant.device_code }),
      });
    } catch {
      continue; // A dropped connection should not throw away the login.
    }
    if (pollRes.status === 429 || pollRes.status >= 500) continue;
    if (pollRes.status === 410) {
      process.stdout.write("\n");
      console.error(color("Code expired or already used. Run the command again.", c.red));
      return null;
    }
    if (!pollRes.ok) {
      process.stdout.write("\n");
      await printUnexpectedResponse(pollRes, "Login poll");
      return null;
    }
    let body: LoginPollBody;
    try {
      body = validateLoginPollBody(await parseJsonResponse<unknown>(pollRes, "Login poll"));
    } catch (error) {
      process.stdout.write("\n");
      handleFatalCliError(error);
      return null;
    }
    if (body.status === "pending") continue;
    if (body.status === "authorized" && body.api_key) {
      process.stdout.write("\n");
      return { apiKey: body.api_key, publicKey: body.public_key };
    }
  }
  process.stdout.write("\n");
  console.error(color("Timed out waiting for authorization.", c.red));
  return null;
}

function cmdLogout(): number {
  const removed = deleteConfig();
  if (removed) {
    console.log(color("✓ Logged out.", c.green));
    console.log(color(`The keys keep working until you revoke them: ${DEFAULT_API}/dashboard/api-keys`, c.dim));
    return 0;
  }
  console.log(color("Nothing to remove.", c.dim));
  return 0;
}

interface KeyInfo {
  type: "public" | "secret";
  project: { id: string; name?: string };
}

/** Asks the API about the key. Returns the reason as text if the key is refused. */
async function fetchKeyInfo(key: string): Promise<KeyInfo | string> {
  const res = await api("/v1/key", { headers: { "X-API-Key": key } });
  if (res.ok) return parseJsonResponse<KeyInfo>(res, "Key check");
  const text = await readResponseText(res);
  let reason = text;
  try {
    reason = (JSON.parse(text) as { error?: string }).error ?? text;
  } catch { /* not JSON */ }
  return `HTTP ${res.status}: ${reason}`;
}

async function cmdWhoami(): Promise<number> {
  const found = getKeyToCheck();
  if (!found) {
    console.error(color("Not logged in. Run `fingerprintiq login`.", c.yellow));
    return 1;
  }
  const { key, source } = found;
  console.log(`Key:     ${color(maskKey(key), c.bold)}`);
  console.log(`Source:  ${color(source, c.dim)}`);
  console.log(`API URL: ${color(apiUrl(), c.dim)}`);
  const info = await fetchKeyInfo(key);
  if (typeof info === "string") {
    console.error(color(`✗ The API refused this key. ${info}`, c.red));
    return 1;
  }
  console.log(`Type:    ${color(info.type, c.dim)}`);
  console.log(`Project: ${color(info.project.name ?? info.project.id, c.dim)}`);
  return 0;
}

async function cmdInit(flags: Record<string, string | boolean>): Promise<number> {
  if ("env-file" in flags) {
    // Node acts on --env-file even after the script name: it stops if the file
    // is missing, and otherwise loads the old key from it over the saved one.
    console.error(color("Use --file <path>. Node reads --env-file itself, so it cannot work here.", c.red));
    return 1;
  }
  // Keys of another project are for this folder only. The login stays as it is.
  const isOwnProject = "project" in flags || "domain" in flags;
  const asked = isOwnProject ? await authorize(flags) : null;
  if (isOwnProject && !asked) return 1;
  const saved = readConfig();
  const key = asked?.apiKey ?? getApiKey();
  if (!key) {
    console.error(color("Not logged in. Run `fingerprintiq login` first.", c.yellow));
    return 1;
  }
  const target = valueFlag(flags, "file") ?? ".env";
  const targetPath = path.resolve(process.cwd(), target);

  const existing = readTextFileIfExists(targetPath);

  const vars: [name: string, value: string, note: string][] = [
    isPublicKey(key) ? [PUBLIC_KEY_VAR, key, "for browser code"] : [SECRET_KEY_VAR, key, "secret, keep it on the server"],
  ];
  // The saved public key belongs to the saved secret key, not to one from the environment.
  const publicKey = asked ? asked.publicKey : saved.apiKey === key ? saved.publicKey : undefined;
  if (publicKey) vars.push([PUBLIC_KEY_VAR, publicKey, "for browser code"]);

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sets = (line: string, name: string) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line);
  const replaced = [...vars.map(([name]) => name), ...(isPublicKey(key) ? [] : [OLD_SECRET_KEY_VAR])];
  const before = existing.split(/\r?\n/);
  const isRenamed = replaced.includes(OLD_SECRET_KEY_VAR) && before.some((line) => sets(line, OLD_SECRET_KEY_VAR));
  const lines = before.filter((line) => !replaced.some((name) => sets(line, name)));
  while (lines[lines.length - 1] === "") lines.pop();
  lines.push(...vars.map(([name, value]) => `${name}=${value}`), "");
  fs.writeFileSync(targetPath, lines.join(eol), { mode: 0o600 });

  console.log(color(`✓ Wrote to ${target}:`, c.green));
  for (const [name, , note] of vars) console.log(`  ${name} ${color(`(${note})`, c.dim)}`);
  if (isRenamed) {
    console.log(color(`${OLD_SECRET_KEY_VAR} is now ${SECRET_KEY_VAR}. Rename it in the code that reads it too.`, c.yellow));
  }
  if (isExposedToGit(targetPath)) {
    console.log(color(`Git does not ignore ${target}. Add it to .gitignore before you commit.`, c.yellow));
  }
  return 0;
}

/** True if the file is in a git repository that would commit it. */
function isExposedToGit(filePath: string): boolean {
  const { status } = spawnSync("git", ["check-ignore", "-q", path.basename(filePath)], {
    cwd: path.dirname(filePath),
    stdio: "ignore",
  });
  return status === 1; // 0: ignored. 128: not a repository. null: no git.
}

async function cmdPing(args: string[]): Promise<number> {
  const found = getKeyToCheck();
  if (!found) {
    console.error(color("Not logged in. Run `fingerprintiq login`.", c.yellow));
    return 1;
  }
  const { key, source } = found;
  const visitorId = args[0];

  if (visitorId) {
    const res = await api(`/v1/visitors/${encodeURIComponent(visitorId)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const body = await res.text();
    console.log(`${color(`HTTP ${res.status}`, res.ok ? c.green : c.red)} ${apiUrl()}/v1/visitors/${visitorId}`);
    try {
      console.log(JSON.stringify(JSON.parse(body), null, 2));
    } catch {
      console.log(body);
    }
    return res.ok ? 0 : 1;
  }

  const info = await fetchKeyInfo(key);
  if (typeof info === "string") {
    console.error(color(`✗ ${apiUrl()} refused this key. ${info}`, c.red));
    return 1;
  }
  console.log(color(`✓ ${apiUrl()} accepts this ${info.type} key for project ${info.project.name ?? info.project.id}`, c.green));
  console.log(color(`  From ${source}`, c.dim));
  return 0;
}

function cmdOpen(args: string[]): number {
  const page = args[0] ?? "dashboard";
  const targets: Record<string, string> = {
    dashboard: `${apiUrl()}/dashboard`,
    docs: "https://docs.fingerprintiq.com",
    keys: `${apiUrl()}/dashboard/api-keys`,
    mcp: `${apiUrl()}/dashboard/mcp`,
    settings: `${apiUrl()}/dashboard/settings`,
    home: apiUrl(),
  };
  const url = targets[page];
  if (!url) {
    console.error(color(`Unknown page: ${page}`, c.red));
    console.error(`Try one of: ${Object.keys(targets).join(", ")}`);
    return 1;
  }
  console.log(`Opening ${color(url, c.cyan)}`);
  openInBrowser(url);
  return 0;
}

/**
 * Can somebody see a browser that we open? A coding agent runs us without a
 * terminal, on the computer of the person who has to confirm, so that alone is
 * no reason to keep it closed.
 */
function hasScreen(): boolean {
  const { CI, SSH_CONNECTION, SSH_TTY, DISPLAY, WAYLAND_DISPLAY, WSL_DISTRO_NAME } = process.env;
  if (CI || SSH_CONNECTION || SSH_TTY) return false;
  return process.platform !== "linux" || Boolean(DISPLAY || WAYLAND_DISPLAY || WSL_DISTRO_NAME);
}

function openInBrowser(url: string): void {
  const platform = process.platform;
  let cmd: string;
  let args: string[];
  if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (platform === "win32") {
    cmd = "cmd";
    args = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  // Every caller prints the URL, so a machine without a browser is not an error.
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const { args, flags } = parseFlags(argv);
  const cmd = args.shift() ?? "help";

  if (flags.version || flags.v || cmd === "version") {
    console.log(VERSION);
    return 0;
  }
  if (flags.help || flags.h) {
    printHelp();
    return 0;
  }

  switch (cmd) {
    case "login": return cmdLogin(flags);
    case "logout": return cmdLogout();
    case "whoami": return cmdWhoami();
    case "init": return cmdInit(flags);
    case "ping": return cmdPing(args);
    case "open": return cmdOpen(args);
    case "keys": {
      const sub = args[0];
      if (sub === "list" || sub === "ls" || !sub) return cmdOpen(["keys"]);
      console.error(color(`Unknown keys subcommand: ${sub}`, c.red));
      return 1;
    }
    case "help":
    case "":
      printHelp();
      return 0;
    default:
      console.error(color(`Unknown command: ${cmd}`, c.red));
      printHelp();
      return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(color(err?.message ?? String(err), c.red));
    process.exit(1);
  }
);
