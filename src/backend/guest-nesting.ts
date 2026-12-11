import type {
  PluginHostCreateInput,
  PluginHostRecord,
  PluginHostUpdateInput,
  PluginHosts,
} from "@termix-ssh/plugin-sdk/backend";
import { isSyncFolder } from "./guest-sync.js";

/** A node of the cluster, as `pvesh get /cluster/status` lists it. */
export interface ProxmoxNodeInfo {
  name: string;
  ip: string | null;
  /** The node the Proxmox host itself is. */
  local: boolean;
}

/**
 * Host writes with a parent host. SDK 2.13.0 (Termix 26.12.1) types
 * parentHostId; drop this once the plugin builds against it.
 */
export type GuestHostInput = PluginHostUpdateInput & {
  parentHostId?: number | null;
};

/** The nodes in `pvesh get /cluster/status` output. */
export function parseClusterNodes(json: string): ProxmoxNodeInfo[] {
  try {
    const data = JSON.parse(json);
    if (!Array.isArray(data)) return [];
    return (data as Array<Record<string, unknown>>)
      .filter(
        (entry) => entry.type === "node" && typeof entry.name === "string",
      )
      .map((entry) => ({
        name: entry.name as string,
        ip: typeof entry.ip === "string" && entry.ip ? entry.ip : null,
        local: entry.local === 1 || entry.local === true,
      }));
  } catch {
    return [];
  }
}

/**
 * The nodes for a discovery: the cluster status when it lists them, else the
 * node entries of `/cluster/resources`. A single node is the one asked.
 */
export function discoveredNodes(
  statusNodes: ProxmoxNodeInfo[],
  resources: Array<Record<string, unknown>>,
): ProxmoxNodeInfo[] {
  if (statusNodes.length > 0) return statusNodes;
  const names = [
    ...new Set(
      resources
        .filter((r) => r.type === "node" && typeof r.node === "string")
        .map((r) => r.node as string),
    ),
  ];
  return names.map((name) => ({ name, ip: null, local: names.length === 1 }));
}

/** Nodes sent back by the import dialog, checked and capped. */
export function readNodes(value: unknown): ProxmoxNodeInfo[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 256)
    .filter(
      (node): node is Record<string, unknown> =>
        !!node &&
        typeof node === "object" &&
        typeof (node as Record<string, unknown>).name === "string",
    )
    .map((node) => ({
      name: String(node.name).slice(0, 255),
      ip: typeof node.ip === "string" && node.ip ? node.ip.slice(0, 255) : null,
      local: node.local === true,
    }));
}

const address = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * The Termix host of each node, by node name. The Proxmox host is its own
 * node. Any other node is the host whose address is the node's address or
 * name; when several match, one with Proxmox turned on wins, then the oldest.
 * Imported guests are never a node, and only hosts the user owns count.
 */
export function findNodeHosts(options: {
  nodes: ProxmoxNodeInfo[];
  hosts: Array<Pick<PluginHostRecord, "id" | "ip">>;
  sourceHostId: number;
  guestHostIds: Set<number>;
  proxmoxHostIds?: Set<number>;
}): Map<string, number> {
  const owned = new Set(options.hosts.map((host) => host.id));
  const out = new Map<string, number>();
  for (const node of options.nodes) {
    if (node.local && owned.has(options.sourceHostId)) {
      out.set(node.name, options.sourceHostId);
      continue;
    }
    const ip = address(node.ip);
    const name = address(node.name);
    const matches = options.hosts.filter((host) => {
      if (options.guestHostIds.has(host.id)) return false;
      const hostAddress = address(host.ip);
      if (!hostAddress) return false;
      return (
        (!!ip && hostAddress === ip) ||
        (!!name && (hostAddress === name || hostAddress.startsWith(`${name}.`)))
      );
    });
    if (matches.length === 0) continue;
    const preferred = matches.filter((host) =>
      options.proxmoxHostIds?.has(host.id),
    );
    const pick = (preferred.length ? preferred : matches).reduce((a, b) =>
      b.id < a.id ? b : a,
    );
    out.set(node.name, pick.id);
  }
  return out;
}

/** True when a host is the guest or sits somewhere under it. */
export function isUnderGuest(
  hosts: Array<Pick<PluginHostRecord, "id" | "parentHostId">>,
  hostId: number,
  guestId: number,
): boolean {
  const parents = new Map(hosts.map((host) => [host.id, host.parentHostId]));
  const seen = new Set<number>();
  let current: number | null | undefined = hostId;
  while (current != null && !seen.has(current)) {
    if (current === guestId) return true;
    seen.add(current);
    current = parents.get(current);
  }
  return false;
}

export interface GuestPlacement {
  /** Fields to write; empty when the guest is already in place. */
  write: { folder?: string; parentHostId?: number | null };
  /** The node host sync nested the guest under, or null. */
  nestedUnder: number | null;
}

/**
 * Where sync puts a guest. A folder or parent the user picked is left alone.
 * A parent sync set (nestedUnder) follows the guest to its node's host, and
 * goes back to the folder when nesting is off or the node has no host. With
 * nesting on, a guest the user nested under any node host is taken over too,
 * since that is the nesting that goes stale after a migration.
 */
export function guestPlacement(options: {
  current: { folder?: string | null; parentHostId?: number | null } | null;
  wantedFolder: string;
  managedFolders: string[];
  nest: boolean;
  /** Every node's host. */
  nodeHostIds: Set<number>;
  /** The host of the guest's node, or null when it has none. */
  nodeHostId: number | null;
  nestedUnder: number | null;
}): GuestPlacement {
  const parent = options.current?.parentHostId ?? null;
  const folder = options.current?.folder ?? null;
  const ours =
    parent !== null &&
    (parent === options.nestedUnder ||
      (options.nest && options.nodeHostIds.has(parent)));
  if (parent !== null && !ours) return { write: {}, nestedUnder: null };
  if (parent === null && !isSyncFolder(folder, options.managedFolders)) {
    return { write: {}, nestedUnder: null };
  }
  if (options.nest && options.nodeHostId !== null) {
    const placed = parent === options.nodeHostId && !folder;
    return {
      write: placed ? {} : { parentHostId: options.nodeHostId },
      nestedUnder: options.nodeHostId,
    };
  }
  if (parent !== null) {
    return {
      write: { folder: options.wantedFolder, parentHostId: null },
      nestedUnder: null,
    };
  }
  return {
    write:
      folder === options.wantedFolder ? {} : { folder: options.wantedFolder },
    nestedUnder: null,
  };
}

const parentsRefused = new WeakSet<object>();

/** False once core refused parentHostId (Termix before 26.12.1). */
export function canNest(hosts: PluginHosts): boolean {
  return !parentsRefused.has(hosts);
}

function refusesParent(error: unknown): boolean {
  return (
    error instanceof Error &&
    /does not take\b[^;]*\bparentHostId/.test(error.message)
  );
}

/**
 * Creates (hostId null) or updates a guest host. Older cores refuse
 * parentHostId, so the write goes again into the folder without it and
 * parents are not sent from then on.
 */
export async function writeGuestHost(
  hosts: PluginHosts,
  hostId: number | null,
  input: GuestHostInput,
  folder: string | null | undefined,
): Promise<PluginHostRecord | null> {
  const send = (body: GuestHostInput) =>
    hostId === null
      ? hosts.create(body as PluginHostCreateInput)
      : hosts.update(hostId, body as PluginHostUpdateInput);
  const { parentHostId, ...rest } = input;
  if (parentHostId === undefined) return send(rest);
  if (canNest(hosts)) {
    try {
      return await send(input);
    } catch (error) {
      if (!refusesParent(error)) throw error;
      parentsRefused.add(hosts);
    }
  }
  return send(
    parentHostId === null || folder === undefined ? rest : { ...rest, folder },
  );
}
