'use client';

import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileText,
  History,
  Loader2,
  ScanText,
  Trash2,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, formatBytes, type AppConfig, type Doc, type DocVersion } from '@/lib/api';
import { Badge, Button, Modal } from './ui';

interface Props {
  docs: Doc[];
  config: AppConfig | null;
  excluded: Set<string>;
  onToggle: (docId: string) => void;
  onChanged: () => void;
}

type Pending = { file: File; existing: { id: string; title: string } } | null;

export function DocumentsPanel({ docs, config, excluded, onToggle, onChanged }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [confirmDelete, setConfirmDelete] = useState<Doc | null>(null);
  const [viewing, setViewing] = useState<Doc | null>(null);
  const [versionTarget, setVersionTarget] = useState<Doc | null>(null);
  const versionInputRef = useRef<HTMLInputElement>(null);

  async function send(file: File, opts: { documentId?: string; asNewDocument?: boolean } = {}) {
    setError(null);
    if (config && file.size > config.maxUploadMb * 1024 * 1024) {
      setError(`“${file.name}” is larger than ${config.maxUploadMb} MB.`);
      return;
    }
    const form = new FormData();
    if (opts.documentId) form.append('documentId', opts.documentId);
    if (opts.asNewDocument) form.append('asNewDocument', 'true');
    form.append('file', file);
    setUploading((u) => [...u, file.name]);
    try {
      await api('/api/documents', { method: 'POST', body: form });
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'possible_new_version') {
        setPending({ file, existing: err.body.existingDocument as { id: string; title: string } });
      } else setError((err as Error).message);
    } finally {
      setUploading((u) => u.filter((n) => n !== file.name));
    }
  }

  async function sendAll(files: FileList | File[]) {
    for (const f of Array.from(files)) await send(f);
  }

  async function doDelete(doc: Doc) {
    setConfirmDelete(null);
    try {
      await api(`/api/documents/${doc.id}`, { method: 'DELETE' });
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 px-4 py-3">
        <h2 className="text-sm font-semibold">Documents</h2>
        <p className="text-xs text-slate-500">Only you can see these. Answers use the checked documents.</p>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void sendAll(e.dataTransfer.files);
          }}
          className={`flex w-full flex-col items-center gap-1 rounded-xl border-2 border-dashed px-3 py-5 text-center transition ${
            dragging ? 'border-accent-500 bg-accent-50' : 'border-slate-300 bg-white hover:border-accent-500'
          }`}
        >
          <UploadCloud size={22} className="text-accent-600" />
          <span className="text-sm font-medium">Drop files or click to upload</span>
          <span className="text-xs text-slate-500">
            PDF, DOCX, TXT, MD, CSV · up to {config?.maxUploadMb ?? 25} MB
          </span>
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept={config?.accepted.join(',') ?? '.pdf,.docx,.txt,.md,.csv'}
          onChange={(e) => {
            if (e.target.files) void sendAll(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={versionInputRef}
          type="file"
          hidden
          accept={config?.accepted.join(',') ?? '.pdf,.docx,.txt,.md,.csv'}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f && versionTarget) void send(f, { documentId: versionTarget.id });
            setVersionTarget(null);
            e.target.value = '';
          }}
        />
        {uploading.map((n) => (
          <p key={n} className="mt-2 flex items-center gap-2 text-xs text-slate-600">
            <Loader2 size={12} className="animate-spin" /> Uploading {n}…
          </p>
        ))}
        {error && (
          <p className="mt-2 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
            <XCircle size={14} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </p>
        )}
      </div>

      <ul className="flex-1 space-y-2 overflow-y-auto px-3 pb-4">
        {docs.length === 0 && <li className="px-1 py-6 text-center text-sm text-slate-500">No documents yet.</li>}
        {docs.map((doc) => (
          <DocItem
            key={doc.id}
            doc={doc}
            included={!excluded.has(doc.id)}
            onToggle={() => onToggle(doc.id)}
            onDelete={() => setConfirmDelete(doc)}
            onNewVersion={() => {
              setVersionTarget(doc);
              versionInputRef.current?.click();
            }}
            onView={() => setViewing(doc)}
            onChanged={onChanged}
          />
        ))}
      </ul>

      {pending && (
        <Modal title="New version?" onClose={() => setPending(null)}>
          <p className="text-sm text-slate-700">
            You already have a document called <strong>{pending.existing.title}</strong>. If “{pending.file.name}” replaces it, upload it as a
            new version: answers will then only use the new version.
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button
              onClick={() => {
                const p = pending;
                setPending(null);
                void send(p.file, { asNewDocument: true });
              }}
            >
              Keep both as separate documents
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const p = pending;
                setPending(null);
                void send(p.file, { documentId: p.existing.id });
              }}
            >
              Upload as new version
            </Button>
          </div>
        </Modal>
      )}

      {confirmDelete && (
        <Modal title="Delete document?" onClose={() => setConfirmDelete(null)}>
          <p className="text-sm text-slate-700">
            <strong>{confirmDelete.title}</strong> will be permanently deleted, including all of its versions and extracted text. Any chat
            answers that used it will be removed. This cannot be undone.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => void doDelete(confirmDelete)}>
              Delete permanently
            </Button>
          </div>
        </Modal>
      )}

      {viewing && <ExtractedTextModal doc={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function statusOf(doc: Doc): { current: DocVersion | undefined; inflight: DocVersion | undefined; latestFailed: DocVersion | undefined } {
  const current = doc.versions.find((v) => v.id === doc.currentVersionId);
  const newest = doc.versions[0];
  const inflight = doc.versions.find((v) => v.status === 'queued' || v.status === 'processing');
  const latestFailed = newest?.status === 'failed' ? newest : undefined;
  return { current, inflight, latestFailed };
}

function DocItem({
  doc,
  included,
  onToggle,
  onDelete,
  onNewVersion,
  onView,
  onChanged,
}: {
  doc: Doc;
  included: boolean;
  onToggle: () => void;
  onDelete: () => void;
  onNewVersion: () => void;
  onView: () => void;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { current, inflight, latestFailed } = statusOf(doc);
  const warnings = current?.warnings ?? [];
  const hasInjection = warnings.some((w) => /instructions aimed at an AI/.test(w));

  return (
    <li className="rounded-xl border border-slate-200 bg-white">
      <div className="flex items-start gap-2 p-3">
        <input
          type="checkbox"
          checked={included && !!current}
          disabled={!current}
          onChange={onToggle}
          className="mt-1 accent-accent-600"
          aria-label={`Use ${doc.title} in answers`}
        />
        <button type="button" onClick={() => setOpen(!open)} className="min-w-0 flex-1 text-left">
          <div className="flex items-center gap-1.5">
            <FileText size={14} className="shrink-0 text-slate-400" />
            <span className="truncate text-sm font-medium" title={doc.title}>
              {doc.title}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {current && <Badge tone="green">v{current.version}</Badge>}
            {current?.pageCount ? <span className="text-xs text-slate-500">{current.pageCount} pages</span> : null}
            {inflight && (
              <Badge tone="blue">
                <Loader2 size={10} className="animate-spin" />
                {current ? `Processing v${inflight.version}` : 'Processing'}
              </Badge>
            )}
            {latestFailed && <Badge tone="red">{current ? `v${latestFailed.version} failed` : 'Failed'}</Badge>}
            {hasInjection && (
              <Badge tone="amber">
                <AlertTriangle size={10} /> Check
              </Badge>
            )}
          </div>
        </button>
        <button type="button" onClick={() => setOpen(!open)} className="rounded p-0.5 text-slate-400 hover:bg-slate-100" aria-label="Details">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
      </div>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-3 py-3 text-xs">
          {latestFailed?.error && (
            <p className="rounded-lg bg-red-50 px-2 py-1.5 text-red-700">
              <strong>v{latestFailed.version} could not be processed:</strong> {latestFailed.error}
              {current && ` Answers still use v${current.version}.`}
            </p>
          )}
          {current?.summary && (
            <div>
              <p className="mb-0.5 font-medium text-slate-700">What’s in it</p>
              <p className="text-slate-600">{current.summary}</p>
            </div>
          )}
          {warnings.length > 0 && (
            <ul className="space-y-1">
              {warnings.map((w, i) => (
                <li key={i} className="flex gap-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-amber-900">
                  <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          )}
          <div>
            <p className="mb-1 flex items-center gap-1 font-medium text-slate-700">
              <History size={12} /> Versions
            </p>
            <ul className="space-y-1">
              {doc.versions.map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-2 text-slate-600">
                  <span className="truncate">
                    v{v.version} · {v.filename} · {formatBytes(v.sizeBytes)} · {new Date(v.createdAt).toLocaleDateString()}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <VersionStatusBadge v={v} isCurrent={v.id === doc.currentVersionId} />
                    {v.id !== doc.currentVersionId && (v.status === 'failed' || v.status === 'superseded') && (
                      <button
                        type="button"
                        className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-red-600"
                        title="Remove this version record"
                        onClick={async () => {
                          await api(`/api/documents/${doc.id}/versions/${v.id}`, { method: 'DELETE' });
                          onChanged();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button onClick={onNewVersion} disabled={!!inflight} className="text-xs">
              <UploadCloud size={13} /> New version
            </Button>
            {current && (
              <Button onClick={onView} className="text-xs">
                <ScanText size={13} /> Extracted text
              </Button>
            )}
            <Button variant="ghost" onClick={onDelete} className="text-xs text-red-600 hover:bg-red-50">
              <Trash2 size={13} /> Delete
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

function VersionStatusBadge({ v, isCurrent }: { v: DocVersion; isCurrent: boolean }) {
  if (isCurrent) return <Badge tone="green">current</Badge>;
  if (v.status === 'superseded') return <Badge>replaced</Badge>;
  if (v.status === 'failed') return <Badge tone="red">failed</Badge>;
  if (v.status === 'queued' || v.status === 'processing') return <Badge tone="blue">processing</Badge>;
  return <Badge>{v.status}</Badge>;
}

function ExtractedTextModal({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const [chunks, setChunks] = useState<Array<{ id: string; kind: string; pageStart: number | null; heading: string | null; content: string }> | null>(
    null,
  );
  useEffect(() => {
    void api<{ chunks: typeof chunks }>(`/api/documents/${doc.id}/chunks`).then((r) => setChunks(r.chunks));
  }, [doc.id]);
  return (
    <Modal title={`Extracted text: ${doc.title}`} onClose={onClose} wide>
      <p className="mb-3 text-xs text-slate-500">
        This is exactly what the assistant can search. If something important is missing or garbled (for example a scanned page or a
        complex table), answers about it will be unreliable.
      </p>
      {!chunks ? (
        <Loader2 className="animate-spin text-slate-400" />
      ) : (
        <ol className="space-y-3">
          {chunks.map((c) => (
            <li key={c.id} className="rounded-lg border border-slate-200 p-3">
              <div className="mb-1 flex gap-2 text-xs text-slate-500">
                {c.pageStart && <span>Page {c.pageStart}</span>}
                {c.heading && <span className="truncate">· {c.heading}</span>}
                {c.kind === 'table' && <Badge tone="blue">table</Badge>}
              </div>
              <pre className="font-sans text-sm whitespace-pre-wrap text-slate-700">{c.content}</pre>
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}
