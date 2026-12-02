"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { toast } from "@/components/ui/toaster";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const PLACEHOLDERS = ["{{name}}", "{{email}}", "{{login_url}}"];

export default function AdminOnboardingEmailPage() {
  const params = useParams();
  const secret = params.secret as string;

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewSubject, setPreviewSubject] = useState("");
  const [previewHtml, setPreviewHtml] = useState("");

  const [enabled, setEnabled] = useState(true);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [html, setHtml] = useState("");
  const [mode, setMode] = useState<"simple" | "html">("simple");

  useEffect(() => {
    async function load() {
      try {
        const res = await fetch("/api/admin?action=onboarding-email");
        if (!res.ok) throw new Error("Failed to load onboarding email settings");
        const data = await res.json();
        setEnabled(data.welcome_email_enabled ?? true);
        setSubject(data.welcome_email_subject ?? "");
        setBody(data.welcome_email_body ?? "");
        setHtml(data.welcome_email_html ?? "");
        if ((data.welcome_email_html ?? "").trim()) setMode("html");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to load settings");
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/admin?action=update-onboarding-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save");
      toast.success("Onboarding email settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const buildPayload = () => ({
    welcome_email_enabled: enabled,
    welcome_email_subject: subject,
    welcome_email_body: body,
    welcome_email_html: html,
  });

  const handlePreview = async () => {
    setPreviewLoading(true);
    try {
      const res = await fetch("/api/admin?action=preview-onboarding-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to render preview");
      setPreviewSubject(data.subject ?? "");
      setPreviewHtml(data.html ?? "");
      setPreviewOpen(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to render preview");
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleTest = async () => {
    setSendingTest(true);
    try {
      // Save current form state first so the test reflects what's on screen
      const saveRes = await fetch("/api/admin?action=update-onboarding-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
      });
      if (!saveRes.ok) {
        const d = await saveRes.json();
        throw new Error(d.error || "Failed to save before test");
      }
      const res = await fetch("/api/admin?action=send-test-onboarding-email", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send test");
      toast.success("Test email sent to your admin email address");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send test email");
    } finally {
      setSendingTest(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="h-8 w-64 rounded-lg bg-gray-200/70" />
        <div className="h-64 rounded-2xl bg-white shadow-sm ring-1 ring-gray-100" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold text-gray-900">Onboarding Email</h2>
          <p className="mt-1 text-sm text-gray-500">
            Configure the welcome email sent to students after they create an account.
          </p>
        </div>
        <Link
          href={`/admin/${secret}/dashboard`}
          className="inline-flex items-center justify-center rounded-xl border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50"
        >
          Back to dashboard
        </Link>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 rounded-xl bg-gray-100 p-1 w-fit">
        <Link
          href={`/admin/${secret}/broadcasts`}
          className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 transition-colors hover:text-gray-900"
        >
          Broadcasts
        </Link>
        <span className="rounded-lg bg-white px-4 py-2 text-sm font-medium text-primary shadow-sm">
          Onboarding Email
        </span>
      </div>

      <form onSubmit={handleSave} className="max-w-3xl space-y-6">
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm space-y-6">
          <div className="flex items-center gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
            <input
              type="checkbox"
              id="welcome-enabled"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-100"
            />
            <div>
              <label htmlFor="welcome-enabled" className="text-sm font-medium text-gray-700">
                Send onboarding email on signup
              </label>
              <p className="text-xs text-gray-400">
                When disabled, no welcome email is sent to new students.
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="welcome-subject" className="block text-sm font-medium text-gray-700">
              Subject
            </label>
            <input
              id="welcome-subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Welcome to EQB — Community Past Questions"
              className="mt-2 block w-full rounded-lg border border-gray-300 px-3.5 py-2.5 text-sm focus:border-primary-600 focus:ring-2 focus:ring-primary-100"
            />
          </div>

          <div>
            <span className="block text-sm font-medium text-gray-700">Body mode</span>
            <div className="mt-2 flex gap-2">
              {(["simple", "html"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  className={`rounded-full border px-4 py-1.5 text-sm font-medium transition-colors ${
                    mode === m
                      ? "border-primary-600 bg-primary-600 text-white"
                      : "border-gray-300 bg-white text-gray-700 hover:border-primary-300"
                  }`}
                >
                  {m === "simple" ? "Simple text" : "Custom HTML"}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-gray-400">
              {mode === "simple"
                ? "Plain text wrapped automatically in the branded EQB email template, with the login button and policy notices appended."
                : "Full HTML email used as-is. You are responsible for the layout and branding."}
            </p>
          </div>

          {mode === "simple" ? (
            <div>
              <label htmlFor="welcome-body" className="block text-sm font-medium text-gray-700">
                Message body
              </label>
              <textarea
                id="welcome-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={12}
                placeholder={"Hi {{name}},\n\nYour account has been created..."}
                className="mt-2 block w-full rounded-lg border border-gray-300 px-3.5 py-2.5 font-mono text-sm focus:border-primary-600 focus:ring-2 focus:ring-primary-100"
              />
              <p className="mt-1.5 text-xs text-gray-400">
                Leave empty to use the default welcome message. Blank lines create paragraphs; single line breaks are preserved.
              </p>
            </div>
          ) : (
            <div>
              <label htmlFor="welcome-html" className="block text-sm font-medium text-gray-700">
                HTML body
              </label>
              <textarea
                id="welcome-html"
                value={html}
                onChange={(e) => setHtml(e.target.value)}
                rows={14}
                placeholder="<div>...</div>"
                className="mt-2 block w-full rounded-lg border border-gray-300 px-3.5 py-2.5 font-mono text-sm focus:border-primary-600 focus:ring-2 focus:ring-primary-100"
              />
              <p className="mt-1.5 text-xs text-gray-400">
                When set, this replaces the entire email — the branded template, login button, and notices are not added.
              </p>
            </div>
          )}

          <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
            <p className="text-xs font-medium text-gray-600">Available placeholders</p>
            <div className="mt-1.5 flex flex-wrap gap-2">
              {PLACEHOLDERS.map((p) => (
                <code key={p} className="rounded bg-white px-2 py-0.5 text-xs text-primary-700 ring-1 ring-gray-200">
                  {p}
                </code>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-gray-400">
              In simple mode, the matric-number reminder and account lockout policy notices are added automatically when applicable.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-primary-600 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-700 disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save Settings"}
            </button>
            <button
              type="button"
              onClick={handlePreview}
              disabled={previewLoading}
              className="rounded-lg border border-gray-300 bg-white px-5 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50"
            >
              {previewLoading ? "Rendering..." : "Preview"}
            </button>
            <button
              type="button"
              onClick={handleTest}
              disabled={sendingTest}
              className="rounded-lg border border-gray-300 bg-white px-5 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50"
            >
              {sendingTest ? "Sending..." : "Send test to my email"}
            </button>
          </div>
        </div>
      </form>

      <Dialog open={previewOpen} onOpenChange={(open) => !open && setPreviewOpen(false)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Email preview</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <p className="text-xs text-gray-500">
              Subject: <span className="font-medium text-gray-700">{previewSubject || "(default subject)"}</span>
            </p>
            <p className="text-xs text-gray-400">
              Preview uses sample data: name &quot;Amara Okafor&quot;, email student@example.edu, no matric number.
            </p>
            <iframe
              title="Onboarding email preview"
              srcDoc={previewHtml}
              className="h-[65vh] w-full rounded-lg border border-gray-200 bg-[#FAF7F4]"
              sandbox=""
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
