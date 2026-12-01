import { describe, expect, it } from "vitest";
import type { PluginHostRecord } from "@termix-ssh/plugin-sdk/frontend";
import {
  guestKey,
  importedGuestKeys,
  linkableHosts,
} from "../../src/frontend/imported-guests";

function host(extra: Partial<PluginHostRecord>): PluginHostRecord {
  return { id: "1", name: "h", ip: "10.0.0.1", port: 22, ...extra };
}

describe("importedGuestKeys", () => {
  it("matches guests by their recorded Proxmox source", () => {
    const keys = importedGuestKeys(
      [
        host({
          pluginSettings: {
            proxmox: {
              proxmoxConfig: {
                source: {
                  source: "proxmox",
                  sourceHostId: 4,
                  node: "pve1",
                  type: "lxc",
                  vmid: 101,
                },
              },
            },
          },
        }),
        host({
          pluginSettings: {
            proxmox: {
              proxmoxConfig: {
                source: {
                  source: "proxmox",
                  sourceHostId: 9,
                  node: "pve1",
                  type: "qemu",
                  vmid: 200,
                },
              },
            },
          },
        }),
      ],
      4,
    );
    expect(keys.has(guestKey({ type: "lxc", vmid: 101 }))).toBe(true);
    expect(keys.size).toBe(1);
  });

  it("falls back to the tags an older import added", () => {
    const keys = importedGuestKeys(
      [host({ tags: ["prod", "proxmox", "qemu", "pve2", "vm-300", "docker"] })],
      4,
    );
    expect([...keys]).toEqual(["qemu:300"]);
    expect(importedGuestKeys([host({ tags: ["proxmox"] })], 4).size).toBe(0);
  });
});

describe("importedGuestKeys across a cluster", () => {
  it("matches guests another node of the same cluster imported", () => {
    const record = host({
      pluginSettings: {
        proxmox: {
          proxmoxConfig: {
            source: {
              source: "proxmox",
              sourceHostId: 9,
              clusterName: "lab",
              node: "pve1",
              type: "qemu",
              vmid: 200,
            },
          },
        },
      },
    });
    expect(importedGuestKeys([record], 4).size).toBe(0);
    expect([...importedGuestKeys([record], 4, "lab")]).toEqual(["qemu:200"]);
  });
});

describe("linkableHosts (#24)", () => {
  const guests = [
    { vmid: 101, type: "qemu", name: "web", ip: "10.0.0.5" },
    { vmid: 102, type: "lxc", name: "DB", ip: null },
    { vmid: 103, type: "lxc", name: "done", ip: "10.0.0.9" },
  ];

  it("matches by address, then by name, and skips imported guests", () => {
    const links = linkableHosts(
      [
        host({ id: "1", name: "pve", ip: "10.0.0.1" }),
        host({ id: "2", name: "my web", ip: "10.0.0.5" }),
        host({ id: "3", name: "db", ip: "10.0.0.20" }),
        host({ id: "4", name: "done", ip: "10.0.0.9" }),
      ],
      guests,
      1,
      new Set(["lxc:103"]),
    );
    expect(links.get(101)?.id).toBe("2");
    expect(links.get(102)?.id).toBe("3");
    expect(links.has(103)).toBe(false);
  });

  it("never links a host that came from Proxmox", () => {
    const links = linkableHosts(
      [host({ id: "2", name: "web", ip: "10.0.0.5", tags: ["proxmox"] })],
      guests,
      1,
      new Set(),
    );
    expect(links.size).toBe(0);
  });
});
