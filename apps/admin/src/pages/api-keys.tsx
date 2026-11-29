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
import { usePermission } from "@/lib/access";
import { fetchApi } from "@/lib/api-client";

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

export function ApiKeysPage(): JSX.Element {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const canWrite = usePermission("apiKeys.write");

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"SERVER" | "CLIENT">("SERVER");
  const [expiresAt, setExpiresAt] = useState("");
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);

  const [rotateKey, setRotateKey] = useState<ApiKey | null>(null);
  const [rotateMode, setRotateMode] = useState<"grace" | "immediate">("grace");
  const [graceHours, setGraceHours] = useState(24);
  const [rotating, setRotating] = useState(false);
  const [rotatedKey, setRotatedKey] = useState<string | null>(null);

  const {
    data: keys,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ["admin-api-keys"],
    queryFn: () => fetchApi<ApiKey[]>("/admin/api-keys"),
  });

  function openCreate(): void {
    setName("");
    setScope("SERVER");
    setExpiresAt("");
    setCreatedKey(null);
    setCreateOpen(true);
  }

  function openRotate(key: ApiKey): void {
    setRotateKey(key);
    setRotateMode("grace");
    setGraceHours(24);
    setRotatedKey(null);
  }

  async function handleCreate(): Promise<void> {
    setCreating(true);
    try {
      const result = await fetchApi<ApiKey & { token: string }>("/admin/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name,
          scope,
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
        }),
      });
      setCreatedKey(result.token);
      await queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
    } finally {
      setCreating(false);
    }
  }

  async function handleRotate(): Promise<void> {
    if (!rotateKey) return;
    setRotating(true);
    try {
      const result = await fetchApi<ApiKey & { token: string }>(
        `/admin/api-keys/${rotateKey.id}/rotate`,
        {
          method: "POST",
          body: JSON.stringify({ mode: rotateMode, graceHours }),
        },
      );
      setRotatedKey(result.token);
      await queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
    } finally {
      setRotating(false);
    }
  }

  async function handleRevoke(id: string): Promise<void> {
    await fetchApi(`/admin/api-keys/${id}`, { method: "DELETE" });
    void queryClient.invalidateQueries({ queryKey: ["admin-api-keys"] });
  }

  async function copy(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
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
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{key.scope}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={stateVariant(state)}>{state}</Badge>
                      </TableCell>
                      <TableCell>
                        {key.expiresAt ? new Date(key.expiresAt).toLocaleDateString() : "—"}
                      </TableCell>
                      {canWrite && (
                        <TableCell>
                          <div className="flex items-center gap-1">
                            {state !== "revoked" && (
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
                            {state !== "revoked" && (
                              <Button
                                size="icon"
                                variant="ghost"
                                onClick={() => {
                                  void handleRevoke(key.id);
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
          )}
        </CardContent>
      </Card>

      {/* Create dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          {createdKey ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.keyCreated")}</DialogTitle>
                <DialogDescription>{t("apiKeys.copyNow")}</DialogDescription>
              </DialogHeader>
              <div className="flex items-center gap-2 rounded-md border bg-muted p-3">
                <code className="flex-1 break-all font-mono text-sm">{createdKey}</code>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => {
                    void copy(createdKey);
                  }}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              <DialogFooter>
                <Button
                  onClick={() => {
                    setCreateOpen(false);
                  }}
                >
                  {t("common.close")}
                </Button>
              </DialogFooter>
            </>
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
                    placeholder="Widget key"
                  />
                </div>
                <div className="space-y-2">
                  <Label>{t("apiKeys.scope")}</Label>
                  <Select
                    value={scope}
                    onValueChange={(v) => {
                      setScope(v as "SERVER" | "CLIENT");
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="SERVER">SERVER</SelectItem>
                      <SelectItem value="CLIENT">CLIENT</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>{t("apiKeys.expires")} (ISO, opcional)</Label>
                  <Input
                    value={expiresAt}
                    onChange={(e) => {
                      setExpiresAt(e.target.value);
                    }}
                    placeholder="2027-01-01T00:00:00Z"
                  />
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
                  disabled={creating || !name.trim()}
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
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.keyRotated")}</DialogTitle>
                <DialogDescription>{t("apiKeys.copyNow")}</DialogDescription>
              </DialogHeader>
              <div className="flex items-center gap-2 rounded-md border bg-muted p-3">
                <code className="flex-1 break-all font-mono text-sm">{rotatedKey}</code>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => {
                    void copy(rotatedKey);
                  }}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              <DialogFooter>
                <Button
                  onClick={() => {
                    setRotateKey(null);
                  }}
                >
                  {t("common.close")}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.rotateTitle")}</DialogTitle>
                <DialogDescription>{t("apiKeys.rotateDescription")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>{t("apiKeys.mode")}</Label>
                  <Select
                    value={rotateMode}
                    onValueChange={(v) => {
                      setRotateMode(v as "grace" | "immediate");
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="grace">{t("apiKeys.grace")}</SelectItem>
                      <SelectItem value="immediate">{t("apiKeys.immediate")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {rotateMode === "grace" && (
                  <div className="space-y-2">
                    <Label>{t("apiKeys.graceHours")}</Label>
                    <Input
                      type="number"
                      min={1}
                      max={168}
                      value={graceHours}
                      onChange={(e) => {
                        setGraceHours(Number(e.target.value));
                      }}
                    />
                  </div>
                )}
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
    </div>
  );
}
