import { useRef, useState } from "react";
import {
  notifyHostsChanged,
  useTranslation,
} from "@termix-ssh/plugin-sdk/frontend";
import { Server, RefreshCw, CheckSquare, Square } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  InlineView,
  Select2,
  FormFooter,
} from "@termix-ssh/plugin-sdk/ui";
import {
  discoverProxmoxGuestsStream,
  importProxmoxHosts,
  listHosts,
} from "./proxmox-api";
import type { PluginHostRecord } from "@termix-ssh/plugin-sdk/frontend";
import type { ProxmoxGuest, ProxmoxNodeInfo } from "./types";
import { resolveProxmoxImportAuth } from "./proxmox-import-auth";
import { guestKey, importedGuestKeys, linkableHosts } from "./imported-guests";
import { proxmoxErrorText } from "./error-codes";
import { docsUrl } from "./docs";

interface ProxmoxDiscoverDialogProps {
  open: boolean;
  onClose: () => void;
  hosts: PluginHostRecord[];
  onHostsChanged: (hosts: PluginHostRecord[]) => void;
  /** Pre-select a specific host and skip the host picker */
  preselectedHostId?: number;
  /** Credential to use for imported hosts */
  defaultCredentialId?: number | null;
  /** Auth type to use for imported hosts */
  defaultAuthType?: string;
  /** Username from the default credential */
  defaultUsername?: string;
}

export function ProxmoxDiscoverDialog({
  open,
  onClose,
  hosts,
  onHostsChanged,
  preselectedHostId,
  defaultCredentialId,
  defaultAuthType,
  defaultUsername,
}: ProxmoxDiscoverDialogProps) {
  const { t } = useTranslation();
  const [selectedHostId, setSelectedHostId] = useState<string>(
    preselectedHostId ? String(preselectedHostId) : "",
  );
  const [discovering, setDiscovering] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const streamCloseRef = useRef<(() => void) | null>(null);
  const [guests, setGuests] = useState<ProxmoxGuest[] | null>(null);
  const [discoveredCredentialId, setDiscoveredCredentialId] = useState<
    number | null
  >(null);
  const [discoveredJumpHosts, setDiscoveredJumpHosts] = useState<
    unknown[] | null
  >(null);
  const [clusterName, setClusterName] = useState<string | null>(null);
  const [nodes, setNodes] = useState<ProxmoxNodeInfo[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  // Guests the user wants as a new host although an existing one matches.
  const [unlinked, setUnlinked] = useState<Set<number>>(new Set());
  const [importing, setImporting] = useState(false);

  // When opened from the dropdown (no preselectedHostId), only show Proxmox-enabled hosts
  const sshHosts = hosts.filter(
    (h) =>
      !("isFolder" in h) &&
      (
        h.pluginSettings as
          Record<string, Record<string, unknown> | undefined> | undefined
      )?.proxmox?.enableProxmox === true,
  );

  // The Proxmox host the discovery runs against; imported guests are grouped
  // into a folder named after it. Use the same id resolution as discovery so
  // it also works when launched directly from a host action (preselectedHostId).
  const effectiveHostId =
    preselectedHostId != null ? String(preselectedHostId) : selectedHostId;
  const sourceHost = hosts.find(
    (h) => !("isFolder" in h) && String(h.id) === effectiveHostId,
  );
  const sourceConfig = (
    sourceHost?.pluginSettings as
      Record<string, Record<string, unknown> | undefined> | undefined
  )?.proxmox?.proxmoxConfig as
    { folderName?: unknown; groupByNode?: unknown } | undefined;
  const folderBase =
    (typeof sourceConfig?.folderName === "string"
      ? sourceConfig.folderName.trim()
      : "") ||
    clusterName ||
    sourceHost?.name ||
    "Proxmox";
  const importFolder = (node: string) =>
    sourceConfig?.groupByNode === true ? `${folderBase} / ${node}` : folderBase;

  function reset() {
    if (!preselectedHostId) setSelectedHostId("");
    setGuests(null);
    setDiscoveredCredentialId(null);
    setDiscoveredJumpHosts(null);
    setClusterName(null);
    setNodes([]);
    setSelected(new Set());
    setUnlinked(new Set());
    streamCloseRef.current?.();
    streamCloseRef.current = null;
    setProgress(null);
    setDiscovering(false);
    setImporting(false);
  }

  function handleDiscover() {
    const hostId =
      preselectedHostId ?? (selectedHostId ? Number(selectedHostId) : null);
    if (!hostId) return;
    setDiscovering(true);
    setGuests(null);
    setDiscoveredCredentialId(null);
    setDiscoveredJumpHosts(null);
    setSelected(new Set());
    setProgress(null);
    streamCloseRef.current?.();
    streamCloseRef.current = discoverProxmoxGuestsStream(hostId, {
      onProgress: (done, total) => setProgress({ done, total }),
      onResult: (result) => {
        setGuests(result.guests);
        setDiscoveredCredentialId(result.credentialId ?? null);
        setDiscoveredJumpHosts(result.jumpHosts ?? null);
        setClusterName(result.clusterName ?? null);
        setNodes(result.nodes ?? []);
        const imported = importedGuestKeys(
          hosts,
          hostId,
          result.clusterName ?? null,
        );
        setSelected(
          new Set(
            result.guests
              .filter(
                (g) => g.status === "running" && !imported.has(guestKey(g)),
              )
              .map((g) => g.vmid),
          ),
        );
        setDiscovering(false);
        setProgress(null);
        streamCloseRef.current = null;
      },
      onError: (message, code) => {
        toast.error(
          proxmoxErrorText(
            t,
            code,
            message ?? t("hosts.proxmoxDiscoveryFailed"),
          ),
        );
        setDiscovering(false);
        setProgress(null);
        streamCloseRef.current = null;
      },
    });
  }

  async function handleImport() {
    if (!guests || selected.size === 0) return;
    setImporting(true);
    try {
      // Prefer explicitly configured credential, then fall back to the host's own credential
      const credId = defaultCredentialId ?? discoveredCredentialId;
      const importAuth = resolveProxmoxImportAuth(defaultAuthType, credId);

      const selectedGuests = guests.filter((g) => selected.has(g.vmid));

      const toImport = selectedGuests.map((g) => ({
        ...(links.has(g.vmid) && !unlinked.has(g.vmid)
          ? { linkHostId: links.get(g.vmid)!.id }
          : {}),
        name: g.name,
        // No IP discovered (e.g. QEMU without a running guest agent): import
        // with a placeholder so the host is created and the user can fill in
        // the real IP. Re-sync keeps the manual value (guest.ip || existing.ip).
        ip: g.ip || "0.0.0.0",
        port: g.connectionType === "rdp" ? 3389 : 22,
        username:
          importAuth.authType === "credential"
            ? ""
            : (defaultUsername ?? "root"),
        folder: importFolder(g.node),
        // Inherit the jump-host chain from the scanned Proxmox host so the
        // imported guests are reachable the same way; user can override.
        jumpHosts: discoveredJumpHosts ?? undefined,
        ...importAuth,
        enableSsh: g.connectionType !== "rdp",
        connectionType: g.connectionType,
        tags: [
          "proxmox",
          g.type,
          g.node,
          g.type === "lxc" ? `ct-${g.vmid}` : `vm-${g.vmid}`,
          ...(g.enableDocker ? ["docker"] : []),
        ],
        // Host settings travel with the import like an export's, keyed by
        // the plugin that keeps them.
        pluginSettings: {
          ...(g.connectionType === "rdp"
            ? { "remote-desktop": { enableRdp: true, rdpPort: 3389 } }
            : {}),
          ...(g.enableDocker ? { docker: { enableDocker: true } } : {}),
          proxmox: {
            proxmoxConfig: {
              source: {
                source: "proxmox",
                sourceHostId: Number(effectiveHostId),
                clusterName,
                node: g.node,
                vmid: g.vmid,
                type: g.type,
                lastSeenAt: new Date().toISOString(),
                lastStatus: g.status,
                missingSince: null,
              },
            },
          },
        },
      }));

      const result = toImport.length
        ? await importProxmoxHosts(toImport, nodes)
        : { success: 0, failed: 0, errors: [] };

      if (toImport.length) {
        const updated = await listHosts();
        onHostsChanged(updated);
        notifyHostsChanged();
      }

      const msg = [
        result.success
          ? t("hosts.proxmoxResultImported", { count: result.success })
          : null,
        result.linked
          ? t("hosts.proxmoxResultLinked", { count: result.linked })
          : null,
        result.failed
          ? t("hosts.proxmoxResultFailed", { count: result.failed })
          : null,
      ]
        .filter(Boolean)
        .join(", ");
      toast.success(t("hosts.proxmoxImportComplete", { summary: msg }));

      if (result.failed === 0) {
        reset();
        onClose();
      }
    } catch (err: any) {
      toast.error(err?.message ?? t("hosts.proxmoxImportFailed"));
    } finally {
      setImporting(false);
    }
  }

  const importedKeys = effectiveHostId
    ? importedGuestKeys(hosts, Number(effectiveHostId), clusterName)
    : new Set<string>();
  const links =
    guests && effectiveHostId
      ? linkableHosts(hosts, guests, Number(effectiveHostId), importedKeys)
      : new Map<number, PluginHostRecord>();

  const nodeGroups = guests
    ? guests.reduce(
        (acc, g) => {
          if (!acc[g.node]) acc[g.node] = [];
          acc[g.node].push(g);
          return acc;
        },
        {} as Record<string, ProxmoxGuest[]>,
      )
    : {};

  const canDiscover = preselectedHostId != null || !!selectedHostId;

  return (
    <InlineView
      open={open}
      onOpenChange={(v) => {
        if (!v) {
          reset();
          onClose();
        }
      }}
      title={t("hosts.proxmoxImportTitle")}
      icon={<Server className="size-4" />}
      actions={
        <a
          href={docsUrl()}
          target="_blank"
          rel="noreferrer"
          className="px-2 text-[10px] text-accent-brand hover:underline"
        >
          {t("hosts.docsLink")}
        </a>
      }
      footer={
        <FormFooter
          onCancel={() => {
            reset();
            onClose();
          }}
          onSave={
            guests !== null && selected.size > 0
              ? () => void handleImport()
              : undefined
          }
          saveLabel={t("hosts.proxmoxImportButton", { count: selected.size })}
          saving={importing}
        />
      }
    >
      <div className="space-y-3">
        {/* Host selector, hidden when launched from a specific host */}
        {!preselectedHostId && (
          <div className="flex gap-2">
            <Select2
              value={selectedHostId}
              onChange={(event) => setSelectedHostId(event.target.value)}
              disabled={discovering}
              placeholder={t("hosts.proxmoxSelectHost")}
              className="flex-1 text-xs h-8"
            >
              {sshHosts.map((h) => (
                <option key={h.id} value={String(h.id)}>
                  {h.name || h.ip}
                </option>
              ))}
            </Select2>
            <Button
              variant="outline"
              disabled={!canDiscover || discovering}
              onClick={handleDiscover}
              className="shrink-0"
            >
              <RefreshCw
                className={`size-3.5 mr-1.5 ${discovering ? "animate-spin" : ""}`}
              />
              {t("hosts.proxmoxDiscover")}
            </Button>
          </div>
        )}

        {/* When launched from a specific host, show Discover directly */}
        {preselectedHostId && !guests && (
          <Button
            size="sm"
            variant="outline"
            disabled={discovering}
            onClick={handleDiscover}
            className="w-full"
          >
            <RefreshCw
              className={`size-3.5 mr-1.5 ${discovering ? "animate-spin" : ""}`}
            />
            {discovering
              ? progress
                ? `${t("hosts.proxmoxDiscovering")} ${progress.done}/${progress.total}`
                : t("hosts.proxmoxDiscovering")
              : t("hosts.proxmoxDiscoverGuests")}
          </Button>
        )}

        {/* Guest list */}
        {guests !== null && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {t("hosts.proxmoxGuestsSelected", {
                  count: guests.length,
                  selected: selected.size,
                })}
              </span>
              <div className="flex gap-3">
                <button
                  className="hover:text-foreground transition-colors"
                  onClick={() =>
                    setSelected(new Set(guests.map((g) => g.vmid)))
                  }
                >
                  {t("hosts.proxmoxSelectAll")}
                </button>
                <button
                  className="hover:text-foreground transition-colors"
                  onClick={() => setSelected(new Set())}
                >
                  {t("hosts.proxmoxDeselectAll")}
                </button>
              </div>
            </div>

            {guests.length === 0 ? (
              <p className="text-xs text-muted-foreground py-4 text-center">
                {t("hosts.proxmoxNoGuests")}
              </p>
            ) : (
              <div className="max-h-64 overflow-y-auto border border-border divide-y divide-border">
                {Object.entries(nodeGroups).map(([node, nodeGuests]) => (
                  <div key={node}>
                    <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground bg-muted/50 uppercase tracking-wider">
                      {node}
                    </div>
                    {nodeGuests.map((g) => (
                      <button
                        key={g.vmid}
                        className="w-full flex items-center gap-2 px-2 py-1.5 text-xs hover:bg-accent transition-colors text-left"
                        onClick={() => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (next.has(g.vmid)) next.delete(g.vmid);
                            else next.add(g.vmid);
                            return next;
                          });
                        }}
                      >
                        {selected.has(g.vmid) ? (
                          <CheckSquare className="size-3.5 text-primary shrink-0" />
                        ) : (
                          <Square className="size-3.5 text-muted-foreground shrink-0" />
                        )}
                        <span className="flex-1 truncate">{g.name}</span>
                        {importedKeys.has(guestKey(g)) && (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {t("hosts.proxmoxGuestImported")}
                          </span>
                        )}
                        {links.has(g.vmid) && (
                          <span
                            role="button"
                            tabIndex={0}
                            title={
                              unlinked.has(g.vmid)
                                ? t("hosts.proxmoxGuestLinkHint", {
                                    name: links.get(g.vmid)!.name,
                                  })
                                : t("hosts.proxmoxGuestNewHostHint")
                            }
                            className="shrink-0 truncate max-w-40 text-[10px] text-accent-brand hover:underline"
                            onClick={(event) => {
                              event.stopPropagation();
                              setUnlinked((prev) => {
                                const next = new Set(prev);
                                if (next.has(g.vmid)) next.delete(g.vmid);
                                else next.add(g.vmid);
                                return next;
                              });
                            }}
                            onKeyDown={(event) => {
                              if (event.key !== "Enter" && event.key !== " ")
                                return;
                              event.preventDefault();
                              event.stopPropagation();
                              (event.currentTarget as HTMLElement).click();
                            }}
                          >
                            {unlinked.has(g.vmid)
                              ? t("hosts.proxmoxGuestNewHost")
                              : t("hosts.proxmoxGuestLinks", {
                                  name: links.get(g.vmid)!.name,
                                })}
                          </span>
                        )}
                        <span className="text-muted-foreground text-[10px] shrink-0">
                          {g.type.toUpperCase()} {g.vmid}
                        </span>
                        <span
                          className={`shrink-0 text-[10px] ${g.status === "running" ? "text-green-400" : "text-muted-foreground"}`}
                        >
                          {g.status}
                        </span>
                        <span
                          className={`shrink-0 text-[10px] font-mono ${
                            g.ip
                              ? "text-muted-foreground"
                              : "text-warning/80 italic"
                          }`}
                        >
                          {g.ip || "no IP"}
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </InlineView>
  );
}
