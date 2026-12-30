"use client";

import { useState } from "react";
import { Drawer } from "vaul";
import { toast } from "sonner";
import { authHeaders, type Me } from "@/lib/auth-store";
import { cn, haptic } from "@/lib/utils";
import { Avatar } from "./avatar";

export function AccountSheet({
  open,
  me,
  onOpenChange,
  onLogout,
}: {
  open: boolean;
  me: Me;
  onOpenChange: (open: boolean) => void;
  onLogout: () => void;
}) {
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const resetForm = () => {
    setOldPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setErr("");
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) resetForm();
    onOpenChange(next);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (newPassword.length < 4) {
      setErr("新密码至少 4 位");
      return;
    }
    if (newPassword !== confirmPassword) {
      setErr("两次输入的新密码不一致");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/password", {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      const data = (await r.json()) as { ok?: boolean; error?: string };
      if (!r.ok || !data.ok) {
        setErr(data.error ?? "修改失败，请重试");
        return;
      }
      haptic(12);
      toast.success("密码已修改");
      resetForm();
      onOpenChange(false);
    } catch {
      setErr("无法连接服务器");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer.Root open={open} onOpenChange={handleOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-ink/35" />
        <Drawer.Content
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[85dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none"
        >
          <div className="shrink-0 cursor-grab pt-3 pb-1 active:cursor-grabbing">
            <div className="mx-auto h-1 w-10 rounded-full bg-line-2 transition-colors hover:bg-ink-3" />
          </div>

          <div className="flex items-center gap-3 px-5 pt-2 pb-4">
            <Avatar name={me.displayName} className="size-10 text-[15px]" />
            <div>
              <Drawer.Title className="font-display text-[18px] tracking-wide text-ink">
                {me.displayName}
              </Drawer.Title>
              <p className="text-[11.5px] text-ink-3">修改登录密码或退出当前账号</p>
            </div>
          </div>

          <form onSubmit={submit} className="flex flex-col gap-2.5 px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
            <PasswordField
              label="原密码"
              value={oldPassword}
              onChange={setOldPassword}
              autoComplete="current-password"
            />
            <PasswordField
              label="新密码"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              placeholder="至少 4 位"
            />
            <PasswordField
              label="确认"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              placeholder="再输一次新密码"
            />

            {err && <p className="px-1 text-[11.5px] text-chili">{err}</p>}

            <button
              type="submit"
              disabled={busy || !oldPassword || !newPassword || !confirmPassword}
              className={cn(
                "mt-2 h-11 rounded-full bg-accent text-[14px] tracking-wider text-white transition",
                "active:scale-[0.98] disabled:opacity-40",
              )}
            >
              {busy ? "保存中…" : "保存新密码"}
            </button>

            <button
              type="button"
              onClick={() => {
                onOpenChange(false);
                onLogout();
              }}
              className="mt-1 h-10 rounded-full border border-line bg-card text-[13px] text-ink-2 transition active:scale-[0.98]"
            >
              退出登录
            </button>
          </form>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  placeholder?: string;
}) {
  return (
    <label className="flex items-center gap-3 rounded-xl border border-line bg-card px-3.5 py-2.5">
      <span className="w-[44px] shrink-0 text-[12px] text-ink-3">{label}</span>
      <input
        type="password"
        value={value}
        autoComplete={autoComplete}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-3"
      />
    </label>
  );
}
