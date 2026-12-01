import type { PluginHostRecord } from "@termix-ssh/plugin-sdk/frontend";

interface GuestRef {
  node: string;
  type: string;
  vmid: number;
}

/** VM ids are unique across a cluster, so a migrated guest keeps its key. */
export function guestKey(guest: Pick<GuestRef, "type" | "vmid">): string {
  return `${guest.type}:${guest.vmid}`;
}

/**
 * Guests of one Proxmox host, or of any node of its cluster, that are already
 * Termix hosts, by guestKey. Matches the source an import records, or the
 * tags older imports carry.
 */
export function importedGuestKeys(
  hosts: PluginHostRecord[],
  sourceHostId: number,
  clusterName: string | null = null,
): Set<string> {
  const keys = new Set<string>();
  for (const host of hosts) {
    const config = host.pluginSettings?.proxmox?.proxmoxConfig as
      | {
          source?: Partial<GuestRef> & {
            source?: string;
            sourceHostId?: number;
            clusterName?: string | null;
          };
        }
      | undefined;
    const source = config?.source;
    if (source?.source === "proxmox") {
      const sameSource =
        Number(source.sourceHostId) === sourceHostId ||
        (!!clusterName && source.clusterName === clusterName);
      if (
        sameSource &&
        source.node &&
        source.type &&
        typeof source.vmid === "number"
      ) {
        keys.add(guestKey(source as GuestRef));
      }
      continue;
    }

    // Imports tag guests "proxmox", type, node, then ct-<id> or vm-<id>.
    const tags = host.tags ?? [];
    const at = tags.indexOf("proxmox");
    const [type, node, idTag] = at === -1 ? [] : tags.slice(at + 1, at + 4);
    const vmid = /^(?:ct|vm)-(\d+)$/.exec(idTag ?? "")?.[1];
    if ((type === "lxc" || type === "qemu") && node && vmid) {
      keys.add(guestKey({ type, vmid: Number(vmid) }));
    }
  }
  return keys;
}

function isImported(host: PluginHostRecord): boolean {
  const config = host.pluginSettings?.proxmox?.proxmoxConfig as
    { source?: { source?: string } } | undefined;
  if (config?.source?.source === "proxmox") return true;
  return (host.tags ?? []).includes("proxmox");
}

/**
 * Hosts the user made before for guests that are not imported yet, by vmid:
 * the one host with the guest's address, else the one with its name. Each
 * host links to one guest at most.
 */
export function linkableHosts(
  hosts: PluginHostRecord[],
  guests: Array<{
    vmid: number;
    type: string;
    name: string;
    ip: string | null;
  }>,
  sourceHostId: number,
  imported: Set<string>,
): Map<number, PluginHostRecord> {
  const candidates = hosts.filter(
    (host) =>
      !("isFolder" in host) &&
      Number(host.id) !== sourceHostId &&
      !isImported(host),
  );
  const taken = new Set<unknown>();
  const out = new Map<number, PluginHostRecord>();
  const only = (list: PluginHostRecord[]) =>
    list.length === 1 && !taken.has(list[0]!.id) ? list[0]! : null;
  for (const guest of guests) {
    if (imported.has(guestKey(guest))) continue;
    const ip = guest.ip?.trim();
    const byIp =
      ip && ip !== "0.0.0.0"
        ? only(candidates.filter((host) => host.ip?.trim() === ip))
        : null;
    const name = guest.name.trim().toLowerCase();
    const match =
      byIp ??
      (name
        ? only(
            candidates.filter(
              (host) => (host.name ?? "").trim().toLowerCase() === name,
            ),
          )
        : null);
    if (match) {
      taken.add(match.id);
      out.set(guest.vmid, match);
    }
  }
  return out;
}
