/**
 * Tool-Surface Filter
 *
 * The operator's settings that prune which tools are registered, to keep a client's tool list —
 * and its token cost — small. They only ever remove tools: they never expose more and never
 * bypass authentication or the read-only mode.
 *
 * Because the filter only removes, a name it does not know must not be dropped quietly. An
 * allowlist of nothing but unknown categories turned into "no limit" and exposed every tool, and a
 * mistyped tool in the exclude list left that tool available (#251). Every name is therefore
 * checked against what exists; an unknown one stops the start, with all of them listed at once.
 * Names match in any case, like every setting with fixed values.
 *
 * @module config/tool-filter
 */

import { ConfigurationError, type ToolDefinition } from "mcp-server-framework";

/** The tool-surface settings as configured (environment or `[tools]` in the config file). */
export interface ToolFilterSettings {
  /** Keep only tools in these categories. `MCP_TOOLS_ALLOWED_CATEGORIES` */
  readonly allowedCategories?: readonly string[] | undefined;
  /** Remove tools in these categories. `MCP_TOOLS_EXCLUDED_CATEGORIES` */
  readonly excludedCategories?: readonly string[] | undefined;
  /** Remove these tools. `MCP_TOOLS_EXCLUDED_TOOLS` */
  readonly excludedTools?: readonly string[] | undefined;
}

/** The names the settings may use. */
export interface KnownTools {
  /** Every tool category (`_meta.category`) */
  readonly categories: readonly string[];
  /** Every registered tool */
  readonly tools: readonly string[];
}

/** The settings in effect, in each name's own spelling. */
export interface AppliedToolFilter {
  readonly allowedCategories: readonly string[];
  readonly excludedCategories: readonly string[];
  readonly excludedTools: readonly string[];
}

/** A configured filter. */
export interface ToolFilter {
  /** Whether a tool stays registered. */
  readonly keep: (tool: ToolDefinition) => boolean;
  /** What the filter applies, for the audit log. */
  readonly applied: AppliedToolFilter;
}

/** What the names of a setting refer to. */
type NameKind = "category" | "tool";

/**
 * Check the settings against the known names and build the filter.
 *
 * @param settings - The configured settings
 * @param known - The names the settings may use
 * @returns The filter, or `undefined` when no setting restricts anything
 * @throws {ConfigurationError} Listing every unknown name, per setting
 */
export function buildToolFilter(settings: ToolFilterSettings, known: KnownTools): ToolFilter | undefined {
  const names: Readonly<Record<NameKind, ReadonlyMap<string, string>>> = {
    category: canonicalNames(known.categories),
    tool: canonicalNames(known.tools),
  };
  const findings: string[] = [];
  /** The setting's names in their own spelling; an unknown one becomes a finding. */
  const resolve = (variable: string, values: readonly string[] | undefined, kind: NameKind): string[] => {
    const resolved: string[] = [];
    const unknown: string[] = [];
    for (const value of values ?? []) {
      const name = names[kind].get(value.toLowerCase());
      if (name === undefined) unknown.push(value);
      else resolved.push(name);
    }
    if (unknown.length > 0) findings.push(describeUnknown(variable, kind, unknown, known.categories));
    return resolved;
  };

  const allowedCategories = resolve("MCP_TOOLS_ALLOWED_CATEGORIES", settings.allowedCategories, "category");
  const excludedCategories = resolve("MCP_TOOLS_EXCLUDED_CATEGORIES", settings.excludedCategories, "category");
  const excludedTools = resolve("MCP_TOOLS_EXCLUDED_TOOLS", settings.excludedTools, "tool");

  if (findings.length > 0) {
    throw new ConfigurationError(`Invalid tool filter settings:\n${findings.map((f) => `  - ${f}`).join("\n")}`, {
      findings,
      recoveryHint:
        "Correct the listed names, in the environment or in the [tools] section of your config file. " +
        "The README lists every category and tool.",
    });
  }

  if (allowedCategories.length + excludedCategories.length + excludedTools.length === 0) return undefined;

  const allowed = new Set(allowedCategories);
  const excludedCategory = new Set(excludedCategories);
  const excludedTool = new Set(excludedTools);
  return {
    keep: (tool) => {
      const category = tool._meta?.category as string | undefined;
      if (allowed.size > 0 && !(category !== undefined && allowed.has(category))) return false;
      if (excludedTool.has(tool.name)) return false;
      return !(category !== undefined && excludedCategory.has(category));
    },
    applied: { allowedCategories, excludedCategories, excludedTools },
  };
}

/** Names by their lowercase form, so that a setting may spell them in any case. */
function canonicalNames(names: readonly string[]): ReadonlyMap<string, string> {
  return new Map(names.map((name) => [name.toLowerCase(), name]));
}

/** One finding: the setting, its unknown names, and for categories the valid ones. */
function describeUnknown(
  variable: string,
  kind: NameKind,
  unknown: readonly string[],
  categories: readonly string[],
): string {
  const names = unknown.map((name) => `"${name}"`).join(", ");
  const label = unknown.length === 1 ? kind : kind === "category" ? "categories" : "tools";
  return kind === "category"
    ? `${variable}: unknown ${label} ${names} (valid: ${categories.join(", ")})`
    : `${variable}: unknown ${label} ${names}`;
}
