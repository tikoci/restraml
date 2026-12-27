/**
 * enrich-openapi.ts — Enrich OpenAPI schema with documentation from rosetta DB
 *
 * Cross-references the rosetta SQLite database (ros-help.db) to add:
 * - externalDocs URLs (manual.mikrotik.com) on operations
 * - Tag descriptions from page titles/URLs
 * - Argument descriptions, from the first of these that has text:
 *     1. the CLI Reference tree of the schema's own RouterOS minor version
 *        (cliref_* tables), or the nearest tree if there is none for it
 *     2. newer CLI Reference trees, the default (newest) first, where the first tree has
 *        the field but no text for it, and its type is the same in both
 *     3. property tables in the manual's prose pages (properties table)
 *   Text from a manual of another minor version ends with a note naming it.
 *
 * The script does NOT write descriptions itself — apart from that version note, all
 * text comes directly from MikroTik's documentation.
 *
 * Run it on a freshly generated openapi.json. A published one already holds
 * descriptions, so other text for the same argument would be added in front of them.
 *
 * Floors: the run fails, and writes nothing, when the share of eligible arguments
 * with a description, or of operations with externalDocs, is below a minimum. See
 * MIN_DESCRIBED_SHARE.
 *
 * Usage:
 *   bun enrich-openapi.ts --openapi openapi.json --db ros-help.db
 *   bun enrich-openapi.ts --openapi openapi.json --db ros-help.db --output enriched.json
 *   bun enrich-openapi.ts --openapi openapi.json --db ros-help.db --dry-run
 *   bun enrich-openapi.ts ... --min-described 0 --min-external-docs 0   # no floors
 *
 * Exit codes:
 *   0 — enrichment successful
 *   1 — error (missing files, invalid input, no CLI Reference data in the DB)
 *   2 — a floor was missed; nothing was written
 */

import { Database } from "bun:sqlite";

// ── Exported types ─────────────────────────────────────────────────────────

export interface PageInfo {
  page_id: number;
  title: string;
  url: string;
  confidence: "high" | "medium" | "low";
  source: string;
}

export interface PropertyInfo {
  name: string;
  type: string | null;
  default_val: string | null;
  description: string;
  section: string | null;
}

export interface EnrichStats {
  totalPaths: number;
  pathsWithDocs: number;
  totalOperations: number;
  operationsWithDocs: number;
  totalArgs: number;
  argsEnriched: number;
  /** Args counted for the described floor; see isEligibleArg() */
  eligibleArgs: number;
  eligibleArgsDescribed: number;
  bySource: { ownTree: number; otherTree: number; prose: number };
  tagsWithDescription: number;
  totalTags: number;
  byConfidence: { high: number; medium: number; low: number };
}

/** One CLI Reference snapshot: rosetta keeps one per manual version ("7.25") */
export interface ManualTree {
  manual_version: string;
  base_url: string;
  is_default: number;
}

export interface ArgDescription {
  /** Markdown, with links made absolute */
  text: string;
  /** Manual version the text was read from */
  manualVersion: string;
  source: "cliref" | "prose";
}

// ── Exported constants ─────────────────────────────────────────────────────

/** Max dirs a page can be linked to before we consider it a noisy "hub" page */
export const HUB_PAGE_THRESHOLD = 12;

/**
 * RouterOS command names that appear as terminal OpenAPI path segments.
 * These are stripped to get the parent directory path for doc matching.
 * Only includes names verified as pure commands (never directories) in
 * /console/inspect — ambiguous names (ping, profile, ssh, etc.) are
 * intentionally excluded so their directory-level docs aren't lost.
 */
export const CMD_NAMES = new Set([
  "print", "export", "import", "reset", "monitor", "listen",
  "enable", "disable", "comment", "move", "unset", "upgrade",
  "reset-counters", "reset-counters-all", "flush", "scan",
  "make-supout", "check-for-updates", "refresh", "release",
  "renew", "cancel", "edit", "fetch", "find", "recursive-print",
]);

/**
 * Arguments that every list menu shares. The CLI Reference explains them once, on its
 * landing page, and leaves them out of the menus' argument tables on purpose, so they
 * say nothing about how complete the descriptions are. `numbers` is the item selector.
 */
export const STANDARD_ARGS = new Set(["comment", "copy-from", "disabled", "numbers", "place-before"]);

/**
 * Commands that work the same in every menu. No menu page documents their arguments, so
 * they don't count for the described floor. Not CMD_NAMES: that also holds commands with
 * documented arguments of their own, such as `fetch` and `import`.
 */
export const GENERIC_COMMANDS = new Set([
  "print", "export", "edit", "find", "monitor", "listen", "enable", "disable",
  "comment", "move", "unset", "cancel", "reset-counters", "reset-counters-all",
]);

/**
 * Floors. Both denominators come from the schema alone, never from the rosetta DB, so
 * data that disappears there lowers the share instead of shrinking the denominator.
 *
 * Measured 2026-12-27 with rosetta v0.12.2 on all 158 published schemas, base and extra
 * (7.9 to 7.26rc4; from inspect.json where there is no openapi.json). 7.24 and newer, which
 * have a CLI Reference tree: 83.7% to 89.2% of eligible args described. All: 61.3% to
 * 66.9% of operations with externalDocs. The loss in #132 left about 2% described.
 *
 * These catch a broad loss, not one menu's: `fetch` is under 0.3% of the eligible args.
 * Before lowering a floor, find out where the text went.
 */
export const MIN_DESCRIBED_SHARE = 0.75;
export const MIN_EXTERNAL_DOCS_SHARE = 0.5;

/**
 * The described floor for schemas older than every CLI Reference tree. Menus renamed or
 * removed before the oldest tree are in no manual, so the share falls with age: 72.9%
 * (7.12.2 extra) to 88.8% in the same measurement.
 */
export const MIN_DESCRIBED_SHARE_OLD = 0.65;

/** Known abbreviation mappings (RouterOS path segment → common page title) */
export const ABBREVIATIONS: Record<string, string[]> = {
  bgp: ["BGP"],
  ospf: ["OSPF"],
  rip: ["RIP"],
  dns: ["DNS"],
  dhcp: ["DHCP"],
  ntp: ["NTP"],
  nat: ["NAT"],
  vlan: ["VLAN"],
  vrrp: ["VRRP"],
  mpls: ["MPLS"],
  ldp: ["LDP"],
  vpls: ["VPLS"],
  ppp: ["PPP"],
  pppoe: ["PPPoE"],
  ipsec: ["IPsec"],
  ipv6: ["IPv6"],
  eoip: ["EoIP"],
  gre: ["GRE"],
  sstp: ["SSTP"],
  snmp: ["SNMP"],
  ssh: ["SSH"],
  smb: ["SMB"],
  upnp: ["UPnP"],
  bfd: ["BFD"],
  lte: ["LTE"],
  wifi: ["WiFi"],
  arp: ["ARP"],
  igmp: ["IGMP Proxy"],
  pim: ["PIM-SM"],
  "is-is": ["IS-IS"],
  zerotier: ["ZeroTier"],
  "caps-man": ["CAPsMAN", "AP Controller (CAPsMAN)"],
  capsman: ["CAPsMAN", "AP Controller (CAPsMAN)"],
  certificate: ["Certificates"],
  hotspot: ["HotSpot - Captive portal", "HotSpot"],
  wireguard: ["WireGuard"],
  radius: ["RADIUS"],
  "dhcp-server": ["DHCP"],
  "dhcp-client": ["DHCP"],
  "dhcp-relay": ["DHCP"],
  firewall: ["Firewall"],
  address: ["IP Addressing"],
  route: ["IP Routing"],
  neighbor: ["Neighbor discovery"],
  settings: ["IP Settings"],
  pool: ["IP Pools"],
  socks: ["SOCKS"],
  proxy: ["Web Proxy"],
  ethernet: ["Ethernet"],
};

// ── Exported pure functions ────────────────────────────────────────────────

/**
 * Convert an OpenAPI path like "/ip/address/{id}" or "/ip/address/set"
 * to the RouterOS dir path "/ip/address".
 */
export function oaPathToRouterOsDir(oaPath: string): string {
  let p = oaPath.replace(/\/\{id\}$/, "");
  const lastSeg = p.split("/").pop() || "";
  if (CMD_NAMES.has(lastSeg)) {
    p = p.split("/").slice(0, -1).join("/");
  }
  return p || "/";
}

/**
 * Check if a page title is relevant to a RouterOS path by looking for
 * word overlap between the title and path segments. Guards against false links
 * like /ip/dhcp-server → "Switch Chip Features".
 */
export function isTitleRelevantToPath(title: string, routerOsPath: string): boolean {
  const titleWords = new Set(
    title.toLowerCase().split(/[\s\-_/()]+/).filter((w) => w.length >= 2),
  );
  const pathSegments = routerOsPath.split("/").filter(Boolean);

  for (const seg of pathSegments) {
    const segWords = seg.toLowerCase().split("-");
    for (const w of segWords) {
      if (w.length < 2) continue;
      for (const tw of titleWords) {
        if (tw.startsWith(w) || w.startsWith(tw)) return true;
      }
    }
  }

  // Also check known abbreviation → title mappings
  for (const seg of pathSegments) {
    const guesses = segmentToTitleGuesses(seg.toLowerCase());
    for (const g of guesses) {
      if (g.toLowerCase() === title.toLowerCase()) return true;
    }
  }

  return false;
}

/**
 * Get only abbreviation-sourced guesses for a segment (for prefix matching).
 * Does NOT include generic title-cased transformations.
 */
export function getAbbreviationGuesses(segment: string): string[] {
  const guesses: string[] = [];
  const lower = segment.toLowerCase();
  if (ABBREVIATIONS[lower]) {
    guesses.push(...ABBREVIATIONS[lower]);
  }
  const parts = segment.split("-");
  if (parts.length > 1) {
    for (const part of parts) {
      if (ABBREVIATIONS[part.toLowerCase()]) {
        guesses.push(...ABBREVIATIONS[part.toLowerCase()]);
      }
    }
  }
  return guesses;
}

/**
 * Generate plausible page title guesses from a RouterOS path segment.
 */
export function segmentToTitleGuesses(segment: string): string[] {
  const guesses: string[] = [];
  const lower = segment.toLowerCase();
  if (ABBREVIATIONS[lower]) {
    guesses.push(...ABBREVIATIONS[lower]);
  }
  const titleCased = segment
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  guesses.push(titleCased);
  const parts = segment.split("-");
  if (parts.length > 1) {
    for (const part of parts) {
      if (ABBREVIATIONS[part.toLowerCase()]) {
        guesses.push(...ABBREVIATIONS[part.toLowerCase()]);
      }
    }
  }
  guesses.push(segment);
  return guesses;
}

/**
 * RouterOS menu and command behind an OpenAPI operation, without a leading slash
 * (the form cliref_entries.source_path uses): PUT /ip/address → ip/address + add.
 */
export function operationTarget(oaPath: string, method: string): { menu: string; command: string } {
  const segments = oaPath.replace(/\/\{id\}$/, "").split("/").filter(Boolean);
  const implied = { put: "add", patch: "set", get: "print", delete: "remove" }[method];
  const command = implied ?? segments.pop() ?? "";
  return { menu: segments.join("/"), command };
}

/**
 * Arguments of other commands that mean the same as the menu's property of that name.
 * Add one only after comparing the two. Left out: `cmd` of /container/shell, which runs
 * in a started container and does not replace the image's default command.
 */
export const SHARED_MENU_ARGS: Record<string, string[]> = {
  "container/run": ["cmd", "entrypoint", "user", "workdir"],
  "container/shell": ["user", "workdir"],
};

/**
 * Whether a command's argument is the menu's own property, so the menu's field describes
 * it. `reset` takes property names. Other commands may reuse a name with another meaning:
 * `ssid` of /interface/wireless/wps-client filters access points.
 */
export function takesMenuProperty(menu: string, command: string, name: string): boolean {
  if (command === "add" || command === "set" || command === "reset") return true;
  return SHARED_MENU_ARGS[`${menu}/${command}`]?.includes(name) ?? false;
}

/** Whether an argument counts for the described floor. Must not depend on the DB. */
export function isEligibleArg(command: string, name: string): boolean {
  return !GENERIC_COMMANDS.has(command) && !STANDARD_ARGS.has(name);
}

/** "7.26rc4" → [7, 26]; null when there is no major.minor at the start */
function parseMinor(version: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(version);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function compareMinor(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}

/**
 * The CLI Reference tree to read first for a RouterOS version: the one for its minor
 * version (prereleases included), otherwise the next newer one, otherwise the default.
 * A 7.22 schema therefore reads the oldest tree and a 7.27beta one the newest.
 */
export function pickTree(trees: ManualTree[], rosVersion: string): ManualTree {
  const fallback = trees.find((t) => t.is_default);
  if (!fallback) throw new Error("The rosetta DB has no default CLI Reference tree (cliref_trees)");
  const wanted = parseMinor(rosVersion);
  if (!wanted) return fallback;
  let best: { tree: ManualTree; minor: [number, number] } | undefined;
  for (const tree of trees) {
    const minor = parseMinor(tree.manual_version);
    if (!minor || compareMinor(minor, wanted) < 0) continue;
    if (!best || compareMinor(minor, best.minor) < 0) best = { tree, minor };
  }
  return best?.tree ?? fallback;
}

/**
 * Code (skipped: it holds no links), or an inline Markdown link from `](` to the end of
 * its destination, which is in angle brackets or bare with balanced parentheses. A title
 * may follow. Not a full Markdown parser: a destination with a backslash escape or
 * nested parentheses doesn't match, so it stays as it is.
 */
const CODE_OR_LINK = new RegExp(
  [
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/,
    /(?<open>\]\(\s*)(?:<(?<bracketed>[^<>\\\n]+)>|(?<bare>(?:[^\s()<>\\]|\([^\s()\\]*\))+))(?=(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?\s*\))/,
  ].map((r) => r.source).join("|"),
  "g",
);

/**
 * Make a CLI Reference description's relative links absolute. The default tree writes
 * them from the site root (`./docs/storage/`), versioned trees from their own base URL
 * (`./storage/`), and some point at the page's raw Markdown copy (`.md`). A link that
 * can't be resolved stays as it is: one bad link must not stop a build.
 */
export function absolutizeLinks(markdown: string, treeBaseUrl: string, pageUrl: string): string {
  return markdown.replace(CODE_OR_LINK, (match, ...rest) => {
    const { open, bracketed, bare } = rest.at(-1) as Record<string, string | undefined>;
    const target = bracketed ?? bare;
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return match;
    let base = treeBaseUrl;
    if (target.startsWith("#")) base = pageUrl;
    else if (/^(\.?\/)?docs\//.test(target)) base = new URL("/", treeBaseUrl).href;
    if (!URL.canParse(target, base)) return match;
    const url = new URL(target, base);
    url.pathname = url.pathname.replace(/\.md$/, "");
    return open + (bracketed ? `<${url.href}>` : url.href);
  });
}

interface ClirefField {
  /** Every type the field is listed with */
  types: Set<string>;
  /** Distinct descriptions with the types they are listed for; several mean ambiguous */
  texts: Map<string, Set<string>>;
}

/**
 * Build the CLI Reference lookup for one schema version. The result maps a menu, command
 * and argument name to a description, or null when no usable text exists.
 */
export function createClirefLookup(db: Database, rosVersion: string) {
  const trees = db.query("SELECT manual_version, base_url, is_default FROM cliref_trees").all() as ManualTree[];
  const ownTree = pickTree(trees, rosVersion);
  const defaultTree = pickTree(trees, "");
  const ownMinor = parseMinor(ownTree.manual_version);
  const wantedMinor = parseMinor(rosVersion);

  /** Trees that may fill a blank: newer than ownTree, the default first, then newest first */
  const newerTrees = trees
    .flatMap((tree) => {
      const minor = parseMinor(tree.manual_version);
      return minor && ownMinor && compareMinor(minor, ownMinor) > 0 ? [{ tree, minor }] : [];
    })
    .sort((a, b) => b.tree.is_default - a.tree.is_default || compareMinor(b.minor, a.minor))
    .map(({ tree }) => tree);

  function loadFields(tree: ManualTree): Map<string, ClirefField> {
    const rows = db.query(`
      SELECT e.source_path AS path, f.name, f.raw_type AS type,
             trim(f.description_markdown, char(9, 10, 13, 32)) AS text, p.url
      FROM cliref_fields f
      JOIN cliref_entries e ON e.id = f.entry_id
      JOIN cliref_pages p ON p.id = e.page_id
      WHERE p.manual_version = ? AND f.field_kind = 'Argument'
    `).all(tree.manual_version) as Array<{ path: string; name: string; type: string; text: string; url: string }>;
    const fields = new Map<string, ClirefField>();
    for (const row of rows) {
      const key = `${row.path} ${row.name}`;
      const field: ClirefField = fields.get(key) ?? { types: new Set(), texts: new Map() };
      field.types.add(row.type);
      if (row.text) {
        const text = absolutizeLinks(row.text, tree.base_url, row.url);
        field.texts.set(text, (field.texts.get(text) ?? new Set()).add(row.type));
      }
      fields.set(key, field);
    }
    return fields;
  }

  const ownFields = loadFields(ownTree);
  const newer = newerTrees.map((tree) => ({ tree, fields: loadFields(tree) }));

  function lookupKey(key: string): ArgDescription | null {
    const own = ownFields.get(key);
    if (!own) return null;
    if (own.texts.size > 0) {
      const [text] = own.texts.keys();
      return own.texts.size === 1 ? { text, manualVersion: ownTree.manual_version, source: "cliref" } : null;
    }
    // Newer text only fills a field this tree has but leaves blank. A changed type (often
    // new enum values) means the newer text may not fit.
    for (const { tree, fields } of newer) {
      const texts = fields.get(key)?.texts;
      if (texts?.size !== 1) continue;
      const [[text, types]] = texts;
      if ([...own.types].every((t) => types.has(t))) {
        return { text, manualVersion: tree.manual_version, source: "cliref" };
      }
    }
    return null;
  }

  return {
    ownTree,
    newerTrees,
    defaultTree,
    /** The schema's version is older than every tree, so ownTree is only the nearest one */
    predatesTrees: !!wantedMinor && trees.every((t) => {
      const minor = parseMinor(t.manual_version);
      return !minor || compareMinor(wantedMinor, minor) < 0;
    }),
    lookup(menu: string, command: string, name: string): ArgDescription | null {
      const commandPath = menu ? `${menu}/${command}` : command;
      return (
        lookupKey(`${commandPath} ${name}`) ??
        (takesMenuProperty(menu, command, name) ? lookupKey(`${menu} ${name}`) : null)
      );
    },
  };
}

/**
 * Merge a rosetta documentation description with the existing structural description.
 * Keep the structural info (type ranges, etc.) in parentheses after the doc text, in a
 * paragraph of its own when the text has several lines (it may end in a list).
 * `manualVersion` adds a note naming the manual the text came from.
 */
export function mergeDescription(rosettaDesc: string, existingDesc: string, manualVersion?: string): string {
  const note = manualVersion ? `\n\n_From the RouterOS ${manualVersion} manual._` : "";
  if (!existingDesc || rosettaDesc.toLowerCase() === existingDesc.toLowerCase()) return rosettaDesc + note;
  const separator = rosettaDesc.includes("\n") ? "\n\n" : " ";
  return `${rosettaDesc}${separator}(${existingDesc})${note}`;
}

/** Floors that were missed, as messages; empty when the enrichment is good enough */
export function missedFloors(
  stats: EnrichStats,
  minDescribed = MIN_DESCRIBED_SHARE,
  minExternalDocs = MIN_EXTERNAL_DOCS_SHARE,
): string[] {
  const missed: string[] = [];
  const check = (label: string, count: number, total: number, min: number) => {
    // An empty total is 0%, not a pass: a schema without arguments is broken too.
    const share = total > 0 ? count / total : 0;
    if (share < min) {
      missed.push(`${label}: ${count}/${total} (${(share * 100).toFixed(1)}%), the floor is ${(min * 100).toFixed(1)}%`);
    }
  };
  check("eligible args with a description", stats.eligibleArgsDescribed, stats.eligibleArgs, minDescribed);
  check("operations with externalDocs", stats.operationsWithDocs, stats.totalOperations, minExternalDocs);
  return missed;
}

// ── CLI entry point ────────────────────────────────────────────────────────

if (import.meta.main) {
  await main();
}

async function main() {
  const { parseArgs } = await import("util");

  const { values: args } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      openapi: { type: "string" },
      db: { type: "string" },
      output: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "min-confidence": { type: "string", default: "medium" },
      "min-described": { type: "string" },
      "min-external-docs": { type: "string", default: String(MIN_EXTERNAL_DOCS_SHARE) },
    },
  });

  if (!args.openapi || !args.db) {
    console.error("Usage: bun enrich-openapi.ts --openapi <openapi.json> --db <ros-help.db> [--output <out.json>] [--dry-run]");
    process.exit(1);
  }

  const openapiPath = args.openapi;
  const dbPath = args.db;
  const outputPath = args.output || openapiPath;
  const dryRun = args["dry-run"] ?? false;
  const minConfidence = args["min-confidence"] as "high" | "medium" | "low";
  const minDescribedArg = args["min-described"] === undefined ? undefined : Number(args["min-described"]);
  const minExternalDocs = Number(args["min-external-docs"]);
  if (![minDescribedArg ?? 0, minExternalDocs].every((n) => n >= 0 && n <= 1)) {
    console.error("--min-described and --min-external-docs take a share from 0 to 1");
    process.exit(1);
  }

  const openapiFile = Bun.file(openapiPath);
  if (!(await openapiFile.exists())) {
    console.error(`OpenAPI file not found: ${openapiPath}`);
    process.exit(1);
  }

  const dbFile = Bun.file(dbPath);
  if (!(await dbFile.exists())) {
    console.error(`Database file not found: ${dbPath}`);
    process.exit(1);
  }

  const schema = await openapiFile.json();
  const db = new Database(dbPath, { readonly: true });
  const rosVersion = String(schema.info?.version ?? "");
  const cliref = createClirefLookup(db, rosVersion);
  const minDescribed = minDescribedArg ?? (cliref.predatesTrees ? MIN_DESCRIBED_SHARE_OLD : MIN_DESCRIBED_SHARE);
  const schemaMinor = parseMinor(rosVersion)?.join(".");

  // ── Prepared statements ────────────────────────────────────────────────

  const stmtCmdPage = db.prepare(`
    SELECT c.page_id, p.title, p.url
    FROM commands c
    JOIN pages p ON c.page_id = p.id
    WHERE c.path = ? AND c.type = 'dir'
  `);

  const stmtPageLinkCount = db.prepare(`
    SELECT COUNT(*) as cnt
    FROM commands
    WHERE page_id = ? AND type = 'dir'
  `);

  const stmtPageByPathTitle = db.prepare(`
    SELECT id as page_id, title, url
    FROM pages
    WHERE title = ?
  `);

  const stmtPageByTitle = db.prepare(`
    SELECT id as page_id, title, url
    FROM pages
    WHERE LOWER(title) = LOWER(?)
    LIMIT 1
  `);

  const stmtPageByTitlePrefix = db.prepare(`
    SELECT id as page_id, title, url
    FROM pages
    WHERE LOWER(title) LIKE (LOWER(?) || '%')
    ORDER BY LENGTH(title)
    LIMIT 1
  `);

  const stmtProperty = db.prepare(`
    SELECT name, type, default_val, description, section
    FROM properties
    WHERE page_id = ? AND LOWER(name) = LOWER(?)
    ORDER BY sort_order
    LIMIT 1
  `);

  // `print` has its own arguments, in a section such as "print parameters". Elsewhere on
  // the page a matching name is a property: `interval` of a scheduler, not of `print`.
  const stmtPrintProperty = db.prepare(`
    SELECT name, type, default_val, description, section
    FROM properties
    WHERE page_id = ? AND LOWER(name) = LOWER(?) AND LOWER(section) LIKE 'print %'
    ORDER BY sort_order
    LIMIT 1
  `);

  // ── Page resolution ──────────────────────────────────────────────────

  function findPageForPath(routerOsPath: string): PageInfo | null {
    // Strategy 1: Pages with path-like titles (e.g., "/routing/bgp")
    const pathTitleResult = stmtPageByPathTitle.get(routerOsPath) as { page_id: number; title: string; url: string } | null;
    if (pathTitleResult) {
      return { ...pathTitleResult, confidence: "high", source: "path-title" };
    }

    // Strategy 2: rosetta commands.page_id, but only if the page isn't a hub
    // AND the page title is relevant to the path
    const cmdResult = stmtCmdPage.get(routerOsPath) as { page_id: number; title: string; url: string } | null;
    if (cmdResult) {
      const linkCount = stmtPageLinkCount.get(cmdResult.page_id) as { cnt: number };
      const isHub = linkCount.cnt > HUB_PAGE_THRESHOLD;
      const isRelevant = isTitleRelevantToPath(cmdResult.title, routerOsPath);
      if (!isHub && isRelevant) {
        return { ...cmdResult, confidence: "high", source: "cmd-link" };
      }
    }

    // Strategy 3: Match page title to meaningful path segments
    const segments = routerOsPath.split("/").filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i];
      const titleGuesses = segmentToTitleGuesses(segment);
      for (const guess of titleGuesses) {
        const result = stmtPageByTitle.get(guess) as { page_id: number; title: string; url: string } | null;
        if (result) {
          const confidence = i === segments.length - 1 ? "medium" : "low";
          return { ...result, confidence, source: "title-match" };
        }
      }
      // Prefix match only for abbreviation-sourced guesses
      const abbrevGuesses = getAbbreviationGuesses(segment);
      for (const guess of abbrevGuesses) {
        if (guess.length < 3) continue;
        const prefixResult = stmtPageByTitlePrefix.get(guess) as { page_id: number; title: string; url: string } | null;
        if (prefixResult && isTitleRelevantToPath(prefixResult.title, routerOsPath)) {
          const confidence = i === segments.length - 1 ? "medium" : "low";
          return { ...prefixResult, confidence, source: "title-prefix" };
        }
      }
    }

    // Strategy 4: Walk up parent paths using commands.page_id
    const parentSegments = routerOsPath.split("/").filter(Boolean);
    for (let i = parentSegments.length - 1; i >= 1; i--) {
      const parentPath = `/${parentSegments.slice(0, i).join("/")}`;
      const parentResult = stmtCmdPage.get(parentPath) as { page_id: number; title: string; url: string } | null;
      if (parentResult) {
        const linkCount = stmtPageLinkCount.get(parentResult.page_id) as { cnt: number };
        const isRelevant = isTitleRelevantToPath(parentResult.title, parentPath);
        if (linkCount.cnt <= HUB_PAGE_THRESHOLD && isRelevant) {
          return { ...parentResult, confidence: "low", source: "parent-cmd" };
        }
      }
    }

    // Strategy 5: Fall back to rosetta's cmd link even if hub, but only if relevant
    if (cmdResult && isTitleRelevantToPath(cmdResult.title, routerOsPath)) {
      return { ...cmdResult, confidence: "low", source: "cmd-link-hub" };
    }

    return null;
  }

  // ── Confidence filter ──────────────────────────────────────────────────

  const confidenceLevels: Record<string, number> = { high: 3, medium: 2, low: 1 };

  function meetsConfidence(pageInfo: PageInfo): boolean {
    return confidenceLevels[pageInfo.confidence] >= confidenceLevels[minConfidence];
  }

  // ── Enrichment ─────────────────────────────────────────────────────────

  const stats: EnrichStats = {
    totalPaths: 0,
    pathsWithDocs: 0,
    totalOperations: 0,
    operationsWithDocs: 0,
    totalArgs: 0,
    argsEnriched: 0,
    eligibleArgs: 0,
    eligibleArgsDescribed: 0,
    bySource: { ownTree: 0, otherTree: 0, prose: 0 },
    tagsWithDescription: 0,
    totalTags: 0,
    byConfidence: { high: 0, medium: 0, low: 0 },
  };

  const pageCache = new Map<string, PageInfo | null>();

  function getPageCached(routerOsDir: string): PageInfo | null {
    const cached = pageCache.get(routerOsDir);
    if (cached !== undefined) return cached;
    const result = findPageForPath(routerOsDir);
    pageCache.set(routerOsDir, result);
    return result;
  }

  // Enrich each path's operations
  const paths = schema.paths as Record<string, Record<string, unknown>>;

  for (const [oaPath, pathItem] of Object.entries(paths)) {
    stats.totalPaths++;
    const routerOsDir = oaPathToRouterOsDir(oaPath);
    const pageInfo = getPageCached(routerOsDir);

    for (const [method, operation] of Object.entries(pathItem)) {
      if (typeof operation !== "object" || operation === null) continue;
      const op = operation as Record<string, unknown>;
      stats.totalOperations++;

      if (pageInfo && meetsConfidence(pageInfo)) {
        op.externalDocs = {
          url: pageInfo.url,
          description: `RouterOS Manual — ${pageInfo.title}`,
        };
        stats.operationsWithDocs++;
      }

      // The CLI Reference is keyed by menu path, so it needs no manual page.
      const target = operationTarget(oaPath, method);
      enrichOperationArgs(op, { ...target, page: pageInfo && meetsConfidence(pageInfo) ? pageInfo : null });
    }

    if (pageInfo && meetsConfidence(pageInfo)) {
      stats.pathsWithDocs++;
      stats.byConfidence[pageInfo.confidence]++;
    }
  }

  // ── Arg enrichment ───────────────────────────────────────────────────

  interface ArgContext {
    menu: string;
    command: string;
    page: PageInfo | null;
  }

  function describeArg(ctx: ArgContext, name: string): ArgDescription | null {
    const fromCliref = cliref.lookup(ctx.menu, ctx.command, name);
    if (fromCliref) return fromCliref;
    if (!ctx.page) return null;
    const stmt = ctx.command === "print" ? stmtPrintProperty : stmtProperty;
    const prop = stmt.get(ctx.page.page_id, name) as PropertyInfo | null;
    if (!prop?.description) return null;
    // rosetta reads prose pages from the default manual only.
    return { text: prop.description, manualVersion: cliref.defaultTree.manual_version, source: "prose" };
  }

  /** Describe one parameter or schema property in place, and count it */
  function enrichArg(ctx: ArgContext, name: string, target: Record<string, unknown>) {
    const eligible = isEligibleArg(ctx.command, name);
    stats.totalArgs++;
    if (eligible) stats.eligibleArgs++;

    const found = describeArg(ctx, name);
    if (!found) return;
    const isOwnVersion = found.manualVersion === schemaMinor;
    target.description = mergeDescription(
      found.text,
      (target.description as string) || "",
      isOwnVersion ? undefined : found.manualVersion,
    );
    stats.argsEnriched++;
    if (eligible) stats.eligibleArgsDescribed++;
    if (found.source === "prose") stats.bySource.prose++;
    else if (isOwnVersion) stats.bySource.ownTree++;
    else stats.bySource.otherTree++;
  }

  function enrichOperationArgs(op: Record<string, unknown>, ctx: ArgContext) {
    if (Array.isArray(op.parameters)) {
      for (const param of op.parameters) {
        if (typeof param !== "object" || param === null || "$ref" in param) continue;
        const p = param as Record<string, unknown>;
        const name = p.name as string;
        if (!name || name.startsWith(".")) continue;
        enrichArg(ctx, name, p);
      }
    }

    const requestBody = op.requestBody as Record<string, unknown> | undefined;
    if (requestBody?.content) {
      const content = requestBody.content as Record<string, unknown>;
      const jsonContent = content["application/json"] as Record<string, unknown> | undefined;
      if (jsonContent?.schema) {
        enrichSchemaProperties(jsonContent.schema as Record<string, unknown>, ctx);
      }
    }

    const responses = op.responses as Record<string, unknown> | undefined;
    if (responses?.["200"]) {
      const resp200 = responses["200"] as Record<string, unknown>;
      if (resp200.content) {
        const respContent = resp200.content as Record<string, unknown>;
        const jsonResp = respContent["application/json"] as Record<string, unknown> | undefined;
        if (jsonResp?.schema) {
          // No menu descriptions here: deep-inspect.ts fills a GET's response with the
          // arguments of RouterOS's `get` (`value-name`, `number`), not the menu's
          // properties, and a menu field called `number` is something else.
          enrichSchemaProperties(jsonResp.schema as Record<string, unknown>, ctx);
        }
      }
    }
  }

  function enrichSchemaProperties(schemaObj: Record<string, unknown>, ctx: ArgContext) {
    if (schemaObj.properties) {
      const props = schemaObj.properties as Record<string, Record<string, unknown>>;
      for (const [name, propSchema] of Object.entries(props)) {
        if (name.startsWith(".")) continue;
        enrichArg(ctx, name, propSchema);
      }
    }

    if (Array.isArray(schemaObj.allOf)) {
      for (const item of schemaObj.allOf) {
        if (typeof item === "object" && item !== null && !("$ref" in item)) {
          enrichSchemaProperties(item as Record<string, unknown>, ctx);
        }
      }
    }

    if (schemaObj.items && typeof schemaObj.items === "object" && !("$ref" in schemaObj.items)) {
      enrichSchemaProperties(schemaObj.items as Record<string, unknown>, ctx);
    }
  }

  // ── Tag enrichment ───────────────────────────────────────────────────

  function enrichTags() {
    const tagSet = new Set<string>();
    for (const pathItem of Object.values(paths)) {
      for (const operation of Object.values(pathItem)) {
        if (typeof operation !== "object" || operation === null) continue;
        const op = operation as Record<string, unknown>;
        if (Array.isArray(op.tags)) {
          for (const t of op.tags) tagSet.add(t as string);
        }
      }
    }

    const tagObjects: Array<Record<string, unknown>> = [];

    for (const tagName of tagSet) {
      stats.totalTags++;
      const tagPath = `/${tagName}`;
      const pageInfo = getPageCached(tagPath);

      if (pageInfo && meetsConfidence(pageInfo)) {
        tagObjects.push({
          name: tagName,
          description: pageInfo.title,
          externalDocs: {
            url: pageInfo.url,
            description: `RouterOS Manual — ${pageInfo.title}`,
          },
        });
        stats.tagsWithDescription++;
      } else {
        tagObjects.push({ name: tagName });
      }
    }

    if (tagObjects.length > 0) {
      tagObjects.sort((a, b) => (a.name as string).localeCompare(b.name as string));
      schema.tags = tagObjects;
    }
  }

  enrichTags();

  // ── Output ─────────────────────────────────────────────────────────────

  function pct(a: number, b: number): string {
    return b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "0%";
  }

  console.log("\n=== OpenAPI Documentation Enrichment ===\n");
  console.log(`Input:  ${openapiPath}`);
  console.log(`DB:     ${dbPath}`);
  console.log(`Output: ${dryRun ? "(dry run)" : outputPath}`);
  console.log(`RouterOS: ${rosVersion || "(unknown)"}; CLI Reference: ${[cliref.ownTree, ...cliref.newerTrees].map((t) => t.manual_version).join(", then ")}`);
  console.log(`Min confidence: ${minConfidence}\n`);

  console.log("Paths:");
  console.log(`  ${stats.pathsWithDocs}/${stats.totalPaths} paths got externalDocs (${pct(stats.pathsWithDocs, stats.totalPaths)})`);
  console.log(`  Confidence: ${stats.byConfidence.high} high, ${stats.byConfidence.medium} medium, ${stats.byConfidence.low} low`);
  console.log("\nOperations:");
  console.log(`  ${stats.operationsWithDocs}/${stats.totalOperations} operations got externalDocs (${pct(stats.operationsWithDocs, stats.totalOperations)})`);
  console.log("\nProperties:");
  console.log(`  ${stats.argsEnriched}/${stats.totalArgs} args enriched with descriptions (${pct(stats.argsEnriched, stats.totalArgs)})`);
  console.log(`  CLI Reference: ${stats.bySource.ownTree} from the schema's own version, ${stats.bySource.otherTree} from another; prose pages: ${stats.bySource.prose}`);
  console.log(`  ${stats.eligibleArgsDescribed}/${stats.eligibleArgs} eligible args described (${pct(stats.eligibleArgsDescribed, stats.eligibleArgs)}, floor ${pct(minDescribed, 1)})`);
  console.log("\nTags:");
  console.log(`  ${stats.tagsWithDescription}/${stats.totalTags} tags got descriptions (${pct(stats.tagsWithDescription, stats.totalTags)})`);

  db.close();

  const missed = missedFloors(stats, minDescribed, minExternalDocs);
  if (missed.length > 0) {
    console.error("\nDocumentation coverage collapsed, nothing written:");
    for (const m of missed) console.error(`  ${m}`);
    console.error("The rosetta DB probably lost data or changed shape. See MIN_DESCRIBED_SHARE in enrich-openapi.ts.");
    process.exit(2);
  }

  if (!dryRun) {
    await Bun.write(outputPath, JSON.stringify(schema, null, 2) + "\n");
    console.log(`\nWrote enriched schema to: ${outputPath}`);
  }
}
