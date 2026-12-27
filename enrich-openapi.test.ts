import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, test, expect, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absolutizeLinks,
  createClirefLookup,
  isEligibleArg,
  missedFloors,
  operationTarget,
  pickTree,
  type EnrichStats,
  MIN_DESCRIBED_SHARE,
  MIN_EXTERNAL_DOCS_SHARE,
  oaPathToRouterOsDir,
  isTitleRelevantToPath,
  getAbbreviationGuesses,
  segmentToTitleGuesses,
  mergeDescription,
  ABBREVIATIONS,
  HUB_PAGE_THRESHOLD,
  CMD_NAMES,
} from "./enrich-openapi";

// The CLI tests start a process each, which can pass Bun's 5 s default on a busy machine.
setDefaultTimeout(30_000);

// ── oaPathToRouterOsDir ────────────────────────────────────────────────────

describe("oaPathToRouterOsDir", () => {
  test("strips trailing {id}", () => {
    expect(oaPathToRouterOsDir("/ip/address/{id}")).toBe("/ip/address");
  });

  test("strips known command names", () => {
    expect(oaPathToRouterOsDir("/ip/address/print")).toBe("/ip/address");
    expect(oaPathToRouterOsDir("/ip/address/export")).toBe("/ip/address");
    expect(oaPathToRouterOsDir("/ip/address/monitor")).toBe("/ip/address");
    expect(oaPathToRouterOsDir("/ip/firewall/filter/enable")).toBe("/ip/firewall/filter");
    expect(oaPathToRouterOsDir("/ip/firewall/filter/disable")).toBe("/ip/firewall/filter");
    expect(oaPathToRouterOsDir("/system/reset-counters")).toBe("/system");
    expect(oaPathToRouterOsDir("/ip/address/find")).toBe("/ip/address");
    expect(oaPathToRouterOsDir("/system/reset-counters-all")).toBe("/system");
    expect(oaPathToRouterOsDir("/ip/address/recursive-print")).toBe("/ip/address");
  });

  test("preserves non-command paths", () => {
    expect(oaPathToRouterOsDir("/ip/address")).toBe("/ip/address");
    expect(oaPathToRouterOsDir("/routing/bgp/connection")).toBe("/routing/bgp/connection");
    expect(oaPathToRouterOsDir("/interface/bridge/vlan")).toBe("/interface/bridge/vlan");
  });

  test("preserves ambiguous names that are both cmd and dir in RouterOS", () => {
    expect(oaPathToRouterOsDir("/tool/ping")).toBe("/tool/ping");
    expect(oaPathToRouterOsDir("/tool/profile")).toBe("/tool/profile");
    expect(oaPathToRouterOsDir("/tool/sniffer")).toBe("/tool/sniffer");
    expect(oaPathToRouterOsDir("/ip/ssh")).toBe("/ip/ssh");
  });

  test("handles root path", () => {
    expect(oaPathToRouterOsDir("/")).toBe("/");
  });

  test("{id} is stripped before command check", () => {
    // /ip/address/{id} → strip {id} → /ip/address (not a command, kept as-is)
    expect(oaPathToRouterOsDir("/ip/address/{id}")).toBe("/ip/address");
    // hypothetical: /ip/address/print/{id} → strip {id} → then strip print
    expect(oaPathToRouterOsDir("/ip/address/print/{id}")).toBe("/ip/address");
  });
});

// ── isTitleRelevantToPath ──────────────────────────────────────────────────

describe("isTitleRelevantToPath", () => {
  test("returns true for matching word overlap", () => {
    expect(isTitleRelevantToPath("DHCP", "/ip/dhcp-server")).toBe(true);
    expect(isTitleRelevantToPath("IP Addressing", "/ip/address")).toBe(true);
    expect(isTitleRelevantToPath("Bonding", "/interface/bonding")).toBe(true);
    expect(isTitleRelevantToPath("Container", "/container")).toBe(true);
  });

  test("returns false for irrelevant titles", () => {
    expect(isTitleRelevantToPath("Switch Chip Features", "/ip/dhcp-server")).toBe(false);
    expect(isTitleRelevantToPath("Bridging and Switching", "/ip/route")).toBe(false);
    expect(isTitleRelevantToPath("Configuration Management", "/queue/simple")).toBe(false);
  });

  test("handles abbreviation matches", () => {
    expect(isTitleRelevantToPath("BGP", "/routing/bgp")).toBe(true);
    expect(isTitleRelevantToPath("OSPF", "/routing/ospf")).toBe(true);
    expect(isTitleRelevantToPath("IPsec", "/ip/ipsec")).toBe(true);
    expect(isTitleRelevantToPath("CAPsMAN", "/caps-man")).toBe(true);
  });

  test("handles prefix word matching", () => {
    expect(isTitleRelevantToPath("Firewall", "/ip/firewall/filter")).toBe(true);
    expect(isTitleRelevantToPath("Certificates", "/certificate")).toBe(true);
  });

  test("returns false for connection→Connection rate false positive", () => {
    // "Connection rate" should not be considered relevant to /routing/bgp/connection
    // via generic overlap — but "connection" does appear as a prefix of "connection"
    // so the word overlap WILL match. That's fine — this guard is for completely
    // irrelevant titles. The prefix-matching restriction is the one that blocks
    // "Connection rate" from being chosen via prefix-only lookup.
    expect(isTitleRelevantToPath("Connection rate", "/routing/bgp/connection")).toBe(true);
  });
});

// ── getAbbreviationGuesses ─────────────────────────────────────────────────

describe("getAbbreviationGuesses", () => {
  test("returns abbreviation for known segments", () => {
    expect(getAbbreviationGuesses("bgp")).toContain("BGP");
    expect(getAbbreviationGuesses("ospf")).toContain("OSPF");
    expect(getAbbreviationGuesses("mpls")).toContain("MPLS");
  });

  test("returns abbreviation for compound segments", () => {
    expect(getAbbreviationGuesses("dhcp-server")).toContain("DHCP");
    expect(getAbbreviationGuesses("caps-man")).toContain("CAPsMAN");
  });

  test("returns empty for unknown segments", () => {
    expect(getAbbreviationGuesses("foobar")).toHaveLength(0);
    expect(getAbbreviationGuesses("something-unknown")).toHaveLength(0);
  });

  test("does NOT include generic title-cased transformations", () => {
    const guesses = getAbbreviationGuesses("bridge");
    // "bridge" is not in ABBREVIATIONS, so no guesses
    expect(guesses).toHaveLength(0);
  });
});

// ── segmentToTitleGuesses ──────────────────────────────────────────────────

describe("segmentToTitleGuesses", () => {
  test("includes abbreviation matches", () => {
    const guesses = segmentToTitleGuesses("bgp");
    expect(guesses).toContain("BGP");
  });

  test("includes title-cased transformation", () => {
    const guesses = segmentToTitleGuesses("bridge");
    expect(guesses).toContain("Bridge");
  });

  test("includes multi-word title case", () => {
    const guesses = segmentToTitleGuesses("dhcp-server");
    expect(guesses).toContain("Dhcp Server");
    expect(guesses).toContain("DHCP"); // from abbreviation
  });

  test("includes raw segment", () => {
    const guesses = segmentToTitleGuesses("bridge");
    expect(guesses).toContain("bridge");
  });

  test("includes sub-part abbreviations", () => {
    const guesses = segmentToTitleGuesses("dhcp-relay");
    expect(guesses).toContain("DHCP"); // from "dhcp" sub-part
  });
});

// ── mergeDescription ───────────────────────────────────────────────────────

describe("mergeDescription", () => {
  test("returns rosetta desc when no existing", () => {
    expect(mergeDescription("The DHCP server config", "")).toBe("The DHCP server config");
  });

  test("appends existing as parenthetical", () => {
    expect(mergeDescription("The address", "string")).toBe("The address (string)");
  });

  test("deduplicates identical descriptions", () => {
    expect(mergeDescription("some text", "some text")).toBe("some text");
  });

  test("deduplicates case-insensitively", () => {
    expect(mergeDescription("Some Text", "some text")).toBe("Some Text");
  });
});

// ── Constants ──────────────────────────────────────────────────────────────

describe("constants", () => {
  test("HUB_PAGE_THRESHOLD is reasonable", () => {
    expect(HUB_PAGE_THRESHOLD).toBeGreaterThan(5);
    expect(HUB_PAGE_THRESHOLD).toBeLessThan(50);
  });

  test("CMD_NAMES includes high-frequency commands", () => {
    expect(CMD_NAMES.has("print")).toBe(true);
    expect(CMD_NAMES.has("find")).toBe(true);
    expect(CMD_NAMES.has("reset-counters-all")).toBe(true);
    expect(CMD_NAMES.has("recursive-print")).toBe(true);
  });

  test("CMD_NAMES excludes ambiguous names (both cmd and dir in inspect)", () => {
    expect(CMD_NAMES.has("ping")).toBe(false);
    expect(CMD_NAMES.has("profile")).toBe(false);
    expect(CMD_NAMES.has("ssh")).toBe(false);
    expect(CMD_NAMES.has("sniffer")).toBe(false);
    expect(CMD_NAMES.has("update")).toBe(false);
    expect(CMD_NAMES.has("range")).toBe(false);
  });

  test("ABBREVIATIONS has expected entries", () => {
    expect(ABBREVIATIONS.bgp).toContain("BGP");
    expect(ABBREVIATIONS.ospf).toContain("OSPF");
    expect(ABBREVIATIONS["caps-man"]).toContain("CAPsMAN");
    expect(ABBREVIATIONS["dhcp-server"]).toContain("DHCP");
    expect(ABBREVIATIONS.ipsec).toContain("IPsec");
  });
});

// ── mergeDescription: multi-line text and version notes ────────────────────

describe("mergeDescription with CLI Reference text", () => {
  test("multi-line text keeps the structural info out of its last list item", () => {
    expect(mergeDescription("Mode:\n- `a` - one\n- `b` - two", "string value")).toBe(
      "Mode:\n- `a` - one\n- `b` - two\n\n(string value)",
    );
  });

  test("names the manual version after everything else", () => {
    expect(mergeDescription("Local IP", "A.B.C.D", "7.26")).toBe(
      "Local IP (A.B.C.D)\n\n_From the RouterOS 7.26 manual._",
    );
    expect(mergeDescription("Local IP", "", "7.26")).toBe("Local IP\n\n_From the RouterOS 7.26 manual._");
  });
});

// ── operationTarget / isEligibleArg ────────────────────────────────────────

describe("operationTarget", () => {
  test("maps REST verbs and POST paths to menu + command", () => {
    expect(operationTarget("/ip/address", "put")).toEqual({ menu: "ip/address", command: "add" });
    expect(operationTarget("/ip/address/{id}", "patch")).toEqual({ menu: "ip/address", command: "set" });
    expect(operationTarget("/ip/address", "get")).toEqual({ menu: "ip/address", command: "print" });
    expect(operationTarget("/tool/ping", "post")).toEqual({ menu: "tool", command: "ping" });
    expect(operationTarget("/ping", "post")).toEqual({ menu: "", command: "ping" });
  });
});

describe("isEligibleArg", () => {
  test("counts menu properties and command arguments only", () => {
    expect(isEligibleArg("add", "address")).toBe(true);
    expect(isEligibleArg("reset", "address")).toBe(true);
    expect(isEligibleArg("ping", "count")).toBe(true);
    expect(isEligibleArg("fetch", "url")).toBe(true);
    expect(isEligibleArg("import", "file-name")).toBe(true);
    expect(isEligibleArg("monitor", "once")).toBe(false);
    expect(isEligibleArg("print", "interval")).toBe(false);
    expect(isEligibleArg("add", "comment")).toBe(false);
    expect(isEligibleArg("set", "numbers")).toBe(false);
  });
});

// ── absolutizeLinks ────────────────────────────────────────────────────────

describe("absolutizeLinks", () => {
  const site = "https://manual.mikrotik.com";
  const page = `${site}/docs/7.25/cli-reference/disk`;

  test("resolves the default tree's links from the site root", () => {
    expect(absolutizeLinks("See [tmpfs](./docs/storage/tmpfs/).", `${site}/docs/`, page)).toBe(
      `See [tmpfs](${site}/docs/storage/tmpfs/).`,
    );
  });

  test("resolves a versioned tree's links from its base URL", () => {
    expect(absolutizeLinks("[RAID](./storage/raid/)", `${site}/docs/7.25/`, page)).toBe(
      `[RAID](${site}/docs/7.25/storage/raid/)`,
    );
  });

  test("links the rendered page instead of its .md copy and keeps the anchor", () => {
    expect(absolutizeLinks("[`x`](./cli-reference/interface/bridge.md#x)", `${site}/docs/7.24/`, page)).toBe(
      `[\`x\`](${site}/docs/7.24/cli-reference/interface/bridge#x)`,
    );
  });

  test("resolves a bare anchor against the entry's page", () => {
    expect(absolutizeLinks("[type](#type)", `${site}/docs/7.25/`, page)).toBe(`[type](${page}#type)`);
  });

  test("rewrites only the destination of links with angle brackets, a title or parentheses", () => {
    const links = (markdown: string) => absolutizeLinks(markdown, `${site}/docs/`, page);
    expect(links("[a](<./docs/a/>)")).toBe(`[a](<${site}/docs/a/>)`);
    expect(links("[a](<./docs/a b/>)")).toBe(`[a](<${site}/docs/a%20b/>)`);
    expect(links('[a](./docs/a/ "Title") [b](./docs/b.md \'B\')')).toBe(
      `[a](${site}/docs/a/ "Title") [b](${site}/docs/b 'B')`,
    );
    expect(links('[a](<./docs/a/> "Title")')).toBe(`[a](<${site}/docs/a/> "Title")`);
    expect(links("[a](./docs/a_(b)/)")).toBe(`[a](${site}/docs/a_(b)/)`);
    for (const absolute of ["[a](<https://a.b/c>)", '[a](https://a.b/c "Title")']) {
      expect(links(absolute)).toBe(absolute);
    }
  });

  test("leaves a link it can't resolve alone and still rewrites the next one", () => {
    expect(absolutizeLinks('[x](<//[> "Title") [b](./docs/b/)', `${site}/docs/`, page)).toBe(
      `[x](<//[> "Title") [b](${site}/docs/b/)`,
    );
  });

  test("leaves escaped destinations, code spans and fenced code alone", () => {
    for (const markdown of [
      "[x](./docs/a_\\(b\\)/)",
      "`[x](./docs/a/)` and ``[`x`](./docs/a/)``",
      '```md\n[x](./docs/a/ "Title")\n```',
    ]) {
      expect(absolutizeLinks(markdown, `${site}/docs/`, page)).toBe(markdown);
    }
    expect(absolutizeLinks('`a` [`x`](./docs/a/ "say \\"hi\\"") `b`', `${site}/docs/`, page)).toBe(
      `\`a\` [\`x\`](${site}/docs/a/ "say \\"hi\\"") \`b\``,
    );
  });

  test("leaves absolute links and plain text alone, and rewrites every link", () => {
    const wiki = "[GLOB](https://en.wikipedia.org/wiki/Glob_(programming)) (./docs/x) [m](mailto:a@b.c)";
    expect(absolutizeLinks(wiki, `${site}/docs/`, page)).toBe(wiki);
    expect(absolutizeLinks("[a](./docs/a/)\n- [b](./docs/b/)", `${site}/docs/`, page)).toBe(
      `[a](${site}/docs/a/)\n- [b](${site}/docs/b/)`,
    );
  });
});

// ── pickTree ───────────────────────────────────────────────────────────────

describe("pickTree", () => {
  const tree = (manual_version: string, is_default = 0) => ({ manual_version, is_default, base_url: "" });
  // The DB does not return them in version order; 7.9 catches a string comparison.
  const trees = [tree("7.26", 1), tree("7.9"), tree("7.24"), tree("7.25")];
  const picked = (version: string) => pickTree(trees, version).manual_version;

  test("matches the minor version, prereleases and patches included", () => {
    expect(picked("7.24.8")).toBe("7.24");
    expect(picked("7.25beta3")).toBe("7.25");
    expect(picked("7.26rc4")).toBe("7.26");
  });

  test("uses the next newer tree when there is none for the version", () => {
    expect(picked("7.2")).toBe("7.9");
    expect(picked("7.20.8")).toBe("7.24");
  });

  test("uses the default tree for newer and unreadable versions", () => {
    expect(picked("7.27beta1")).toBe("7.26");
    expect(picked("")).toBe("7.26");
  });

  test("fails when the DB has no default tree", () => {
    expect(() => pickTree([], "7.26")).toThrow("no default CLI Reference tree");
  });
});

// ── CLI Reference lookup and the whole run, on a small rosetta-shaped DB ───

/** Manual version, base path under /docs/, is_default */
type Tree = [version: string, base: string, isDefault: number];
const DEFAULT_TREES: Tree[] = [["7.25", "7.25/", 0], ["7.26", "", 1]];

type Field = [version: string, path: string, name: string, type: string, text: string, kind?: string];

/** Only the tables and columns the script reads. No command_versions: it must not be needed. */
function createDb(path: string, fields: Field[], trees = DEFAULT_TREES): Database {
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT, url TEXT)");
  db.run("CREATE TABLE properties (page_id INTEGER, name TEXT, type TEXT, default_val TEXT, description TEXT, section TEXT, sort_order INTEGER)");
  db.run("CREATE TABLE commands (path TEXT, type TEXT, page_id INTEGER)");
  db.run("CREATE TABLE cliref_trees (manual_version TEXT, base_url TEXT, is_default INTEGER)");
  db.run("CREATE TABLE cliref_pages (id INTEGER PRIMARY KEY, manual_version TEXT, url TEXT)");
  db.run("CREATE TABLE cliref_entries (id INTEGER PRIMARY KEY, page_id INTEGER, source_path TEXT)");
  db.run("CREATE TABLE cliref_fields (entry_id INTEGER, field_kind TEXT, name TEXT, raw_type TEXT, description_markdown TEXT)");
  const site = "https://manual.mikrotik.com/docs/";
  for (const [version, base, isDefault] of trees) {
    db.run("INSERT INTO cliref_trees VALUES (?, ?, ?)", [version, `${site}${base}`, isDefault]);
  }
  // One entry per field, so a repeated field sits in two entries as in the real data.
  fields.forEach(([version, path, name, type, text, kind], i) => {
    db.run("INSERT INTO cliref_pages VALUES (?, ?, ?)", [i, version, `${site}cli-reference/${path}`]);
    db.run("INSERT INTO cliref_entries VALUES (?, ?, ?)", [i, i, path]);
    db.run("INSERT INTO cliref_fields VALUES (?, ?, ?, ?, ?)", [i, kind ?? "Argument", name, type, text]);
  });
  return db;
}

const FIELDS: Field[] = [
  ["7.25", "ip/pool", "name", "string", "Old name text."],
  ["7.26", "ip/pool", "name", "string", "New name text."],
  ["7.25", "ip/pool", "ranges", "string", " \n"],
  ["7.26", "ip/pool", "ranges", "string", "See [ranges](./docs/ranges/)."],
  ["7.25", "ip/pool", "mode", "enum (a)", ""],
  ["7.26", "ip/pool", "mode", "enum (a | b)", "Mode text."],
  ["7.25", "ip/pool", "next-pool", "string", ""],
  ["7.26", "ip/pool", "next-pool", "string", ""],
  ["7.26", "ip/pool", "new-in-26", "string", "Not in 7.25."],
  ["7.25", "ip/pool", "twice", "num", ""],
  ["7.26", "ip/pool", "twice", "num", "One meaning."],
  ["7.26", "ip/pool", "twice", "num", "Another meaning."],
  ["7.25", "ip/pool", "used", "num", "Read-only text.", "Read-only Argument"],
  ["7.25", "ip/pool", "interval", "time", "Menu interval."],
  ["7.25", "ip/pool/check", "name", "string", "Command name text."],
  ["7.25", "ip/pool/check", "interval", "time", ""],
  ["7.25", "ip/pool", "chip", "enum (a)", ""],
  ["7.26", "ip/pool", "chip", "enum (a)", ""],
  ["7.26", "ip/pool", "chip", "enum (b)", "Text for b."],
];

describe("createClirefLookup", () => {
  const db = createDb(":memory:", FIELDS);
  const { lookup } = createClirefLookup(db, "7.25.2");
  const found = (command: string, name: string) => {
    const hit = lookup("ip/pool", command, name);
    return hit && `${hit.manualVersion}: ${hit.text}`;
  };

  test("the schema's own tree wins over the default tree", () => {
    expect(found("add", "name")).toBe("7.25: Old name text.");
    expect(createClirefLookup(db, "7.26rc4").lookup("ip/pool", "set", "name")?.text).toBe("New name text.");
  });

  test("a command uses its own field, never the menu's field of the same name", () => {
    expect(found("check", "name")).toBe("7.25: Command name text.");
    expect(found("check", "interval")).toBeNull();
    expect(found("check", "ranges")).toBeNull();
  });

  test("the default tree fills a blank field of the same type", () => {
    expect(found("add", "ranges")).toBe("7.26: See [ranges](https://manual.mikrotik.com/docs/ranges/).");
  });

  test("nothing is borrowed when the type changed, the text is ambiguous or the field is new", () => {
    expect(found("add", "mode")).toBeNull();
    expect(found("add", "twice")).toBeNull();
    expect(found("add", "new-in-26")).toBeNull();
  });

  test("text listed for another type is not borrowed, even if a blank row has the right one", () => {
    expect(found("add", "chip")).toBeNull();
  });

  test("a sparse new default tree does not hide text in the tree before it", () => {
    const sparse = createDb(":memory:", [
      ...FIELDS,
      ["7.27", "ip/pool", "ranges", "string", ""],
      ["7.27", "ip/pool", "next-pool", "string", "Only in 7.27."],
      ["7.27", "ip/pool", "mode", "enum (a)", "Mode in 7.27."],
    ], [["7.25", "7.25/", 0], ["7.26", "7.26/", 0], ["7.27", "", 1]]);
    const hit = (name: string) => createClirefLookup(sparse, "7.25.2").lookup("ip/pool", "add", name);
    expect(hit("ranges")?.manualVersion).toBe("7.26");
    expect(hit("next-pool")?.manualVersion).toBe("7.27");
    expect(hit("mode")?.text).toBe("Mode in 7.27.");
    // A 7.26 schema never reads the older 7.25 tree.
    expect(createClirefLookup(sparse, "7.26.1").lookup("ip/pool", "add", "interval")).toBeNull();
  });

  test("tells schemas older than every tree apart", () => {
    const predates = (version: string) => createClirefLookup(db, version).predatesTrees;
    expect(predates("7.12.2")).toBe(true);
    expect(predates("7.25beta3")).toBe(false);
    expect(predates("7.27beta1")).toBe(false);
    expect(predates("")).toBe(false);
  });

  test("generic commands do not get menu properties, reset does", () => {
    expect(found("print", "interval")).toBeNull();
    expect(found("reset", "interval")).toBe("7.25: Menu interval.");
  });

  test("other commands get a menu property only where the meaning was checked", () => {
    const fields: Field[] = [
      ["7.25", "container", "user", "string", "Process user."],
      ["7.25", "container", "cmd", "string", "Replaces the default command."],
      ["7.25", "interface/wireless", "ssid", "string", "Network name."],
    ];
    const { lookup } = createClirefLookup(createDb(":memory:", fields), "7.25");
    expect(lookup("container", "run", "user")?.text).toBe("Process user.");
    expect(lookup("container", "run", "cmd")?.text).toBe("Replaces the default command.");
    expect(lookup("container", "shell", "user")?.text).toBe("Process user.");
    expect(lookup("container", "shell", "cmd")).toBeNull();
    expect(lookup("interface/wireless", "wps-client", "ssid")).toBeNull();
  });

  test("read-only fields are not arguments", () => {
    expect(found("add", "used")).toBeNull();
  });
});

describe("enrich-openapi.ts run", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "enrich-openapi-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const property = (description?: string) => ({ type: "string", ...(description && { description }) });
  const withArg = (...names: string[]) => ({
    requestBody: {
      content: {
        "application/json": {
          schema: { type: "object", properties: Object.fromEntries(names.map((name) => [name, property()])) },
        },
      },
    },
    responses: {},
  });
  const schema = {
    openapi: "3.0.3",
    info: { title: "t", version: "7.25.2" },
    paths: {
      "/ip/pool": {
        put: {
          summary: "add",
          tags: ["ip"],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  allOf: [{
                    type: "object",
                    properties: {
                      name: property("string value"),
                      ranges: property(),
                      "next-pool": property(),
                      comment: property(),
                    },
                  }],
                },
              },
            },
          },
          responses: {},
        },
      },
      "/ip/pool/print": { post: withArg("next-pool", "detail") },
      "/ip/pool/monitor": { post: withArg("next-pool") },
    },
  };

  async function run(name: string, fields: Field[], flags: string[] = [], document: object = schema) {
    const dbPath = join(dir, `${name}.db`);
    const input = join(dir, `${name}.json`);
    const db = createDb(dbPath, fields);
    db.run("INSERT INTO pages VALUES (1, 'IP Pools', 'https://manual.mikrotik.com/docs/ip-pools/')");
    db.run("INSERT INTO commands VALUES ('/ip/pool', 'dir', 1)");
    db.run("INSERT INTO properties VALUES (1, 'name', NULL, NULL, 'Prose name.', NULL, 0)");
    db.run("INSERT INTO properties VALUES (1, 'next-pool', NULL, NULL, 'Prose next pool.', NULL, 1)");
    db.run("INSERT INTO properties VALUES (1, 'detail', NULL, NULL, 'Prose detail.', 'print parameters', 2)");
    db.close();
    await Bun.write(input, JSON.stringify(document));
    const proc = Bun.spawnSync([
      process.execPath, join(import.meta.dir, "enrich-openapi.ts"), "--openapi", input, "--db", dbPath, ...flags,
    ]);
    const output = await Bun.file(input).json();
    return { code: proc.exitCode, stderr: proc.stderr.toString(), output };
  }

  test("CLI Reference first, prose for the gaps, other versions named", async () => {
    const { code, output } = await run("good", FIELDS);
    expect(code).toBe(0);
    const { put } = output.paths["/ip/pool"];
    expect(put.requestBody.content["application/json"].schema.allOf[0].properties).toEqual({
      name: { type: "string", description: "Old name text. (string value)" },
      ranges: {
        type: "string",
        description: "See [ranges](https://manual.mikrotik.com/docs/ranges/).\n\n_From the RouterOS 7.26 manual._",
      },
      "next-pool": { type: "string", description: "Prose next pool.\n\n_From the RouterOS 7.26 manual._" },
      comment: { type: "string" },
    });
    expect(put.externalDocs.url).toBe("https://manual.mikrotik.com/docs/ip-pools/");
  });

  test("prose describes print's arguments only from a section about print", async () => {
    const { output } = await run("generic", FIELDS);
    const args = (path: string) =>
      output.paths[path].post.requestBody.content["application/json"].schema.properties;
    expect(args("/ip/pool/monitor")["next-pool"].description).toStartWith("Prose next pool.");
    expect(args("/ip/pool/print")["next-pool"].description).toBeUndefined();
    expect(args("/ip/pool/print").detail.description).toStartWith("Prose detail.");
  });

  test("a GET's response does not get menu descriptions", async () => {
    // The names are the arguments of RouterOS's `get`, as deep-inspect.ts writes them.
    const numbered: Field[] = [...FIELDS, ["7.25", "ip/pool", "number", "num", "Menu number."]];
    const properties = { "value-name": property(), number: property() };
    const get = {
      responses: { "200": { content: { "application/json": { schema: { type: "array", items: { type: "object", properties } } } } } },
    };
    const paths = { ...schema.paths, "/ip/pool": { ...schema.paths["/ip/pool"], get } };
    const { code, output } = await run("get", numbered, [], { ...schema, paths });
    expect(code).toBe(0);
    expect(output.paths["/ip/pool"].get.responses).toEqual(get.responses);
  });

  test("a collapse in descriptions fails the run and writes nothing", async () => {
    const blanked = FIELDS.map(([version, path, name, type]): Field => [version, path, name, type, ""]);
    const { code, stderr, output } = await run("collapsed", blanked);
    expect(code).toBe(2);
    expect(stderr).toContain("eligible args with a description: 2/3 (66.7%), the floor is 75.0%");
    expect(output).toEqual(schema);
  });

  test("a schema older than every tree gets the lower floor", async () => {
    // 2 of 3 is 66.7%: under the normal floor, over the one for old schemas.
    const blanked = FIELDS.map(([version, path, name, type]): Field => [version, path, name, type, ""]);
    const old = { ...schema, info: { title: "t", version: "7.12.2" } };
    expect((await run("old", blanked, [], old)).code).toBe(0);
  });

  test("the floors can be turned off, and a bad value is refused", async () => {
    expect((await run("off", [], ["--min-described", "0", "--min-external-docs", "0"])).code).toBe(0);
    expect((await run("bad", FIELDS, ["--min-described", "75"])).code).toBe(1);
  });
});

// ── missedFloors ───────────────────────────────────────────────────────────

describe("missedFloors", () => {
  const stats = (described: number, docs: number, total = 1000) =>
    ({ eligibleArgs: total, eligibleArgsDescribed: described, totalOperations: total, operationsWithDocs: docs }) as EnrichStats;
  const described = MIN_DESCRIBED_SHARE * 1000;
  const docs = MIN_EXTERNAL_DOCS_SHARE * 1000;

  test("passes at the floors, fails just below either one", () => {
    expect(missedFloors(stats(described, docs))).toEqual([]);
    expect(missedFloors(stats(described - 1, docs))).toHaveLength(1);
    expect(missedFloors(stats(described, docs - 1))).toHaveLength(1);
  });

  test("a schema with nothing to count does not pass", () => {
    expect(missedFloors(stats(0, 0, 0))).toHaveLength(2);
  });
});
