import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { usePermission } from "@/lib/access";
import { fetchApi } from "@/lib/api-client";

const WIDGET_GUIDE_URL = "https://jvillatox.github.io/loyaltyos/docs/integrations/widget";

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scope: string;
  isActive: boolean;
  expiresAt: string | null;
  lastUsedAt: string | null;
  previousKeyExpiresAt: string | null;
  createdAt: string;
}

type KeyState = "active" | "revoked" | "expired";
type KeyScope = "SERVER" | "CLIENT";
type Expiry = "none" | "30" | "90" | "365";
type RotateWindow = "immediate" | "24" | "72" | "168";

interface RevealedKey {
  token: string;
  scope: KeyScope;
}

function keyState(key: ApiKey): KeyState {
  if (!key.isActive) return "revoked";
  if (key.expiresAt && new Date(key.expiresAt) < new Date()) return "expired";
  return "active";
}

function stateVariant(state: KeyState): "secondary" | "destructive" | "outline" {
  if (state === "active") return "secondary";
  if (state === "revoked") return "destructive";
  return "outline";
}

/** Keys minted before the `loak_` prefix exist were stored insecurely (seed `dev-key`). */
function isLegacyKey(key: ApiKey): boolean {
  return !key.prefix.startsWith("loak_");
}

function scopeTypeLabelKey(scope: KeyScope): string {
  return scope === "SERVER" ? "apiKeys.scopeTypeServer" : "apiKeys.scopeTypeWidget";
}

function scopeTooltipKey(scope: KeyScope): string {
  return scope === "SERVER" ? "apiKeys.scopeServer" : "apiKeys.scopeClient";
}

function stateLabelKey(state: KeyState): string {
  if (state === "active") return "apiKeys.statusActive";
  if (state === "revoked") return "apiKeys.statusRevoked";
  return "apiKeys.statusExpired";
}

export function ApiKeysPage(): JSX.Element {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const canWrite = usePermission("apiKeys.write");
  const canWriteServer = usePermission("apiKeys.server.write");

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<KeyScope | "">("");
  const [expiry, setExpiry] = useState<Expiry>("none");
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<RevealedKey | null>(null);

  const [rotateKey, setRotateKey] = useState<ApiKey | null>(null);
  const [rotateWindow, setRotateWindow] = useState<RotateWindow>("24");
  const [rotating, setRotating] = useState(false);
  const [rotatedKey, setRotatedKey] = useState<RevealedKey | null>(null);

  const [revokeKey, setRevokeKey] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);

  const {
    data: keys,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ["admin-api-keys"],
    queryFn: () => fetchApi<ApiKey[]>("/admin/api-keys"),
  });

  function canManage(key: ApiKey): boolean {
    if (key.scope === "SERVER") return canWriteServer;
    return canWrite;
  }

  function openCreate(): void {
    setName("");
    setScope("");
    setExpiry("none");
    setCreatedKey(null);
    setCreateOpen(true);
  }

  function openRotate(key: ApiKey): void {
    setRotateKey(key);
    setRotateWindow("24");
    setRotatedKey(null);
  }

  async function handleCreate(): Promise<void> {
    setCreating(true);
    try {
      const days = expiry === "none" ? null : Number(expiry);
      const expiresAt =
        days === null ? undefined : new Date(Date.now() + days * 86_400_000).toISOString();
      const result = await fetchApi<ApiKey & { token: string }>("/admin/api-keys", {
        method: "POST",
        body: JSON.stringify({ name, scope, expiresAt }),
      });
      setCreatedKey({ token: result.token, scope: result.scope as KeyScope });
      await queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
    } finally {
      setCreating(false);
    }
  }

  async function handleRotate(): Promise<void> {
    if (!rotateKey) return;
    setRotating(true);
    try {
      const mode = rotateWindow === "immediate" ? "immediate" : "grace";
      const graceHours = rotateWindow === "immediate" ? undefined : Number(rotateWindow);
      const result = await fetchApi<ApiKey & { token: string }>(
        `/admin/api-keys/${rotateKey.id}/rotate`,
        {
          method: "POST",
          body: JSON.stringify({ mode, graceHours }),
        },
      );
      setRotatedKey({ token: result.token, scope: result.scope as KeyScope });
      await queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
    } finally {
      setRotating(false);
    }
  }

  async function handleRevoke(): Promise<void> {
    if (!revokeKey) return;
    setRevoking(true);
    try {
      await fetchApi(`/admin/api-keys/${revokeKey.id}`, { method: "DELETE" });
      await queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
    } finally {
      setRevoking(false);
      setRevokeKey(null);
    }
  }

  async function copy(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
  }

  function renderRevealed(title: string, revealed: RevealedKey, onClose: () => void): JSX.Element {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t("apiKeys.copyNow")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-md border bg-muted p-3">
            <code className="flex-1 break-all font-mono text-sm">{revealed.token}</code>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void copy(revealed.token);
              }}
            >
              <Copy className="mr-2 h-4 w-4" />
              {t("apiKeys.copy")}
            </Button>
          </div>
          {revealed.scope === "CLIENT" && (
            <a
              href={WIDGET_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-primary underline underline-offset-4"
            >
              {t("apiKeys.widgetGuideLink")}
            </a>
          )}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold">{t("navigation.apiKeys")}</h1>
        {canWrite && (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            {t("common.create")}
          </Button>
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("navigation.apiKeys")}</CardTitle>
          <CardDescription>{t("apiKeys.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={`sk-${String(i)}`} className="h-10 w-full" />
              ))}
            </div>
          ) : isError ? (
            <p className="text-destructive">{t("apiKeys.loadFailed")}</p>
          ) : (
            <TooltipProvider>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("common.name")}</TableHead>
                    <TableHead>{t("apiKeys.key")}</TableHead>
                    <TableHead>{t("apiKeys.scope")}</TableHead>
                    <TableHead>{t("apiKeys.status")}</TableHead>
                    <TableHead>{t("apiKeys.expires")}</TableHead>
                    {canWrite && <TableHead className="w-24" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {keys?.map((key) => {
                    const state = keyState(key);
                    const previousExpiresAt = key.previousKeyExpiresAt
                      ? new Date(key.previousKeyExpiresAt)
                      : null;
                    const legacy = isLegacyKey(key);
                    const scope: KeyScope = key.scope === "SERVER" ? "SERVER" : "CLIENT";
                    return (
                      <TableRow key={key.id}>
                        <TableCell>
                          <span className="font-medium">{key.name}</span>
                          {previousExpiresAt && previousExpiresAt > new Date() ? (
                            <span className="ml-2 text-xs text-muted-foreground">
                              {t("apiKeys.previousValidUntil", {
                                date: previousExpiresAt.toLocaleString(),
                              })}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <span className="font-mono text-sm">{key.prefix}…</span>
                          {legacy && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {t("apiKeys.legacyKeyHint")}
                            </p>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Badge variant="outline">{t(scopeTypeLabelKey(scope))}</Badge>
                              </TooltipTrigger>
                              <TooltipContent>{t(scopeTooltipKey(scope))}</TooltipContent>
                            </Tooltip>
                            {legacy && (
                              <Badge variant="outline" className="border-amber-500 text-amber-600">
                                {t("apiKeys.legacyKey")}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={stateVariant(state)}>{t(stateLabelKey(state))}</Badge>
                        </TableCell>
                        <TableCell>
                          {key.expiresAt ? new Date(key.expiresAt).toLocaleDateString() : "—"}
                        </TableCell>
                        {canWrite && (
                          <TableCell>
                            <div className="flex items-center gap-1">
                              {state !== "revoked" && canManage(key) && (
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  onClick={() => {
                                    openRotate(key);
                                  }}
                                  title={t("apiKeys.rotate")}
                                >
                                  <RefreshCw className="h-4 w-4" />
                                </Button>
                              )}
                              {state !== "revoked" && canManage(key) && (
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  onClick={() => {
                                    setRevokeKey(key);
                                  }}
                                  title={t("apiKeys.revoke")}
                                >
                                  <Trash2 className="h-4 w-4 text-destructive" />
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                  {keys?.length === 0 && (
                    <TableRow>
                      <TableCell
                        colSpan={canWrite ? 6 : 5}
                        className="text-center text-muted-foreground"
                      >
                        {t("common.noResults")}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </TooltipProvider>
          )}
        </CardContent>
      </Card>

      {/* Create dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          {createdKey ? (
            renderRevealed(t("apiKeys.keyCreated"), createdKey, () => {
              setCreateOpen(false);
            })
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.createTitle")}</DialogTitle>
                <DialogDescription>{t("apiKeys.createDescription")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>{t("common.name")}</Label>
                  <Input
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                    }}
                    placeholder={t("apiKeys.namePlaceholder")}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{t("apiKeys.scope")}</Label>
                  <Select
                    value={scope}
                    onValueChange={(v) => {
                      setScope(v as KeyScope);
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder={t("apiKeys.selectScope")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="CLIENT">{t("apiKeys.scopeClient")}</SelectItem>
                      {canWriteServer && (
                        <SelectItem value="SERVER">{t("apiKeys.scopeServer")}</SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>{t("apiKeys.expiry")}</Label>
                  <Select
                    value={expiry}
                    onValueChange={(v) => {
                      setExpiry(v as Expiry);
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t("apiKeys.expiryNone")}</SelectItem>
                      <SelectItem value="30">{t("apiKeys.expiry30")}</SelectItem>
                      <SelectItem value="90">{t("apiKeys.expiry90")}</SelectItem>
                      <SelectItem value="365">{t("apiKeys.expiry365")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    setCreateOpen(false);
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  onClick={() => {
                    void handleCreate();
                  }}
                  disabled={creating || !name.trim() || !scope}
                >
                  <KeyRound className="mr-2 h-4 w-4" />
                  {t("common.create")}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Rotate dialog */}
      <Dialog
        open={rotateKey !== null}
        onOpenChange={(open) => {
          if (!open) setRotateKey(null);
        }}
      >
        <DialogContent>
          {rotatedKey ? (
            renderRevealed(t("apiKeys.keyRotated"), rotatedKey, () => {
              setRotateKey(null);
            })
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.rotateTitle")}</DialogTitle>
                <DialogDescription>{t("apiKeys.rotateDescription")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>{t("apiKeys.rotationWindow")}</Label>
                  <Select
                    value={rotateWindow}
                    onValueChange={(v) => {
                      setRotateWindow(v as RotateWindow);
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="immediate">{t("apiKeys.rotateImmediate")}</SelectItem>
                      <SelectItem value="24">{t("apiKeys.rotate24h")}</SelectItem>
                      <SelectItem value="72">{t("apiKeys.rotate3d")}</SelectItem>
                      <SelectItem value="168">{t("apiKeys.rotate7d")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    setRotateKey(null);
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  onClick={() => {
                    void handleRotate();
                  }}
                  disabled={rotating}
                >
                  <RefreshCw className="mr-2 h-4 w-4" />
                  {t("apiKeys.rotate")}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Revoke confirmation dialog */}
      <Dialog
        open={revokeKey !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeKey(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("apiKeys.revokeConfirmTitle")}</DialogTitle>
            <DialogDescription>{t("apiKeys.revokeConfirmDesc")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setRevokeKey(null);
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                void handleRevoke();
              }}
              disabled={revoking}
            >
              <Trash2 className="mr-2 h-4 w-4" />
              {t("apiKeys.revoke")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
