'use client';

import {
  AlertTriangle,
  Ban,
  FileText,
  Files,
  Settings2,
  Loader2,
  LogOut,
  MessageSquarePlus,
  PanelLeft,
  SearchX,
  Send,
  Trash2,
  UserX,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  askStream,
  getToken,
  pagesLabel,
  setToken,
  type AppConfig,
  type PersonalChat,
  type Citation,
  type Conversation,
  type Doc,
  type Message,
} from '@/lib/api';
import { AnswerContent, SourceText } from './AnswerContent';
import { AISettings, names } from './AISettings';
import { DocumentsPanel } from './DocumentsPanel';
import { Badge, Button, Modal } from './ui';

export function Workspace() {
  const router = useRouter();
  const [me, setMe] = useState<{ email: string } | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [personal, setPersonal] = useState<PersonalChat>();
  const [settings, setSettings] = useState(false);
  useEffect(() => {
    const token = getToken();
    const checkSession = () => {
      if (getToken() !== token) window.location.reload();
    };
    window.addEventListener('storage', checkSession);
    return () => window.removeEventListener('storage', checkSession);
  }, []);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [citation, setCitation] = useState<Citation | null>(null);
  const [showDocs, setShowDocs] = useState(false);
  const [showConvs, setShowConvs] = useState(false);
  const [deleteAccount, setDeleteAccount] = useState(false);

  // ---- loading ------------------------------------------------------------
  useEffect(() => {
    if (!getToken()) {
      router.replace('/login');
      return;
    }
    api<{ user: { email: string } }>('/api/auth/me')
      .then((r) => setMe(r.user))
      .catch(() => router.replace('/login'));
    api<AppConfig>('/api/config').then(setConfig).catch(() => {});
  }, [router]);

  const loadDocs = useCallback(async () => {
    const r = await api<{ documents: Doc[] }>('/api/documents');
    setDocs(r.documents);
  }, []);
  const loadConvs = useCallback(async () => {
    const r = await api<{ conversations: Conversation[] }>('/api/conversations');
    setConversations(r.conversations);
  }, []);

  useEffect(() => {
    if (!me) return;
    void loadDocs();
    void loadConvs();
  }, [me, loadDocs, loadConvs]);

  // Poll while anything is processing.
  const processing = docs.some((d) => d.versions.some((v) => v.status === 'queued' || v.status === 'processing'));
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(() => void loadDocs(), 2000);
    return () => clearInterval(t);
  }, [processing, loadDocs]);

  const justCreated = useRef<string | null>(null);
  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      return;
    }
    if (justCreated.current === activeId) {
      justCreated.current = null; // messages are being streamed into state by <Chat>
      return;
    }
    api<{ messages: Message[] }>(`/api/conversations/${activeId}`)
      .then((r) => setMessages(r.messages))
      .catch(() => setActiveId(null));
  }, [activeId]);

  const readyDocs = docs.filter((d) => d.currentVersionId);
  const scope = useMemo(() => {
    const ids = readyDocs.filter((d) => !excluded.has(d.id)).map((d) => d.id);
    return ids.length === readyDocs.length ? null : ids;
  }, [readyDocs, excluded]);

  const currentVersionByDoc = useMemo(() => new Map(docs.map((d) => [d.id, d.versions.find((v) => v.id === d.currentVersionId)?.version])), [docs]);

  async function logout() {
    setPersonal(undefined);
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setToken(null);
    router.replace('/login');
  }

  if (!me) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="animate-spin text-slate-400" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {settings && config && <AISettings config={config} active={personal} onClose={() => setSettings(false)}
        onChange={value => { setPersonal(value); setSettings(false); setShowConvs(false); }} />}
      {config?.demoMode && !personal && (
        <div className="bg-amber-100 px-4 py-1.5 text-center text-xs text-amber-900">
          Demo mode shows extracts from your documents.{' '}
          <button className="font-semibold underline" onClick={() => { setShowConvs(false); setSettings(true); }}>Add an API key</button> for AI answers.
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {/* Conversations */}
        <aside
          className={`${showConvs ? 'flex' : 'hidden'} absolute inset-y-0 left-0 z-30 w-64 flex-col border-r border-slate-200 bg-white md:static md:flex`}
        >
          <div className="flex items-center gap-2 px-4 py-3">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-accent-600 text-white">
              <FileText size={15} />
            </div>
            <span className="font-semibold">DocChat</span>
          </div>
          <div className="px-3">
            <Button
              variant="secondary"
              className="w-full"
              onClick={() => {
                setActiveId(null);
                setShowConvs(false);
              }}
            >
              <MessageSquarePlus size={15} /> New chat
            </Button>
          </div>
          <ul className="mt-3 flex-1 space-y-0.5 overflow-y-auto px-2">
            {conversations.map((c) => (
              <li key={c.id} className="group flex items-center">
                <button
                  onClick={() => {
                    setActiveId(c.id);
                    setShowConvs(false);
                  }}
                  className={`min-w-0 flex-1 truncate rounded-lg px-2 py-1.5 text-left text-sm ${
                    c.id === activeId ? 'bg-slate-100 font-medium' : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {c.title}
                </button>
                <button
                  className="invisible rounded p-1 text-slate-400 group-hover:visible hover:text-red-600"
                  aria-label="Delete chat"
                  onClick={async () => {
                    await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
                    if (c.id === activeId) setActiveId(null);
                    void loadConvs();
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </li>
            ))}
          </ul>
          <div className="border-t border-slate-200 p-3 text-xs">
            <p className="truncate text-slate-600" title={me.email}>
              {me.email}
            </p>
            {config && (
              <button onClick={() => { setShowConvs(false); setSettings(true); }} className="mt-2 flex w-full items-center gap-2 rounded-lg border border-slate-200 p-2 text-left hover:bg-slate-50">
                <Settings2 size={16} className="shrink-0 text-accent-600" />
                <span className="min-w-0"><span className="block font-medium">AI settings</span>
                  <span className="block truncate text-slate-500">{personal ? names[personal.provider] + ' · ' + personal.model :
                    config.demoMode ? 'Extractive demo' : config.llm.provider + ' · ' + config.llm.model}</span>
                </span>
              </button>
            )}
            <div className="mt-2 flex gap-1">
              <Button variant="ghost" className="px-2 text-xs" onClick={() => void logout()}>
                <LogOut size={13} /> Sign out
              </Button>
              <Button variant="ghost" className="px-2 text-xs text-red-600" onClick={() => setDeleteAccount(true)}>
                <UserX size={13} /> Delete account
              </Button>
            </div>
          </div>
        </aside>

        {/* Chat */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 bg-white px-3 py-2 md:hidden">
            <button onClick={() => setShowConvs(!showConvs)} className="rounded p-1.5 hover:bg-slate-100" aria-label="Chats">
              <PanelLeft size={18} />
            </button>
            <span className="text-sm font-medium">DocChat</span>
            <button onClick={() => setShowDocs(!showDocs)} className="rounded p-1.5 hover:bg-slate-100" aria-label="Documents">
              <Files size={18} />
            </button>
          </div>
          <Chat
            personal={personal}
            conversationId={activeId}
            messages={messages}
            setMessages={setMessages}
            onCreated={(id) => {
              justCreated.current = id;
              setActiveId(id);
              void loadConvs();
            }}
            onAnswered={() => void loadConvs()}
            scope={scope}
            readyCount={readyDocs.length}
            processing={processing}
            onCite={setCitation}
            currentVersionByDoc={currentVersionByDoc}
          />
        </main>

        {/* Documents */}
        <aside
          className={`${showDocs ? 'flex' : 'hidden'} absolute inset-y-0 right-0 z-30 w-80 flex-col border-l border-slate-200 bg-slate-50 lg:static lg:flex`}
        >
          <DocumentsPanel
            docs={docs}
            config={config}
            excluded={excluded}
            onToggle={(id) =>
              setExcluded((s) => {
                const n = new Set(s);
                if (n.has(id)) n.delete(id);
                else n.add(id);
                return n;
              })
            }
            onChanged={() => {
              void loadDocs();
              if (activeId) void api<{ messages: Message[] }>(`/api/conversations/${activeId}`).then((r) => setMessages(r.messages));
            }}
          />
        </aside>
      </div>

      {citation && (
        <Modal title="Source" onClose={() => setCitation(null)} wide>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <FileText size={15} className="text-slate-400" />
            <span className="font-medium">{citation.title}</span>
            <Badge>v{citation.version}</Badge>
            {pagesLabel(citation) && <Badge tone="blue">{pagesLabel(citation)}</Badge>}
            {citation.heading && <span className="text-slate-500">· {citation.heading}</span>}
          </div>
          {currentVersionByDoc.get(citation.documentId) === undefined ? (
            <p className="mb-3 rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-600">This document is no longer available.</p>
          ) : currentVersionByDoc.get(citation.documentId) !== citation.version ? (
            <p className="mb-3 flex gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              This answer came from version {citation.version}. The document has since been replaced by version{' '}
              {currentVersionByDoc.get(citation.documentId)}. Ask again for an answer based on the current version.
            </p>
          ) : null}
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <SourceText citation={citation} />
          </div>
        </Modal>
      )}

      {deleteAccount && <DeleteAccountModal onClose={() => setDeleteAccount(false)} onDeleted={() => router.replace('/signup')} />}
    </div>
  );
}

function Chat({
  personal,
  conversationId,
  messages,
  setMessages,
  onCreated,
  onAnswered,
  scope,
  readyCount,
  processing,
  onCite,
  currentVersionByDoc,
}: {
  personal?: PersonalChat;
  conversationId: string | null;
  currentVersionByDoc: Map<string, number | undefined>;
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  onCreated: (id: string) => void;
  onAnswered: () => void;
  scope: string[] | null;
  readyCount: number;
  processing: boolean;
  onCite: (c: Citation) => void;
}) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(conversationId);
  useEffect(() => {
    // Switching chats mid-answer: keep streaming server-side, but stop drawing into this view.
    activeRef.current = conversationId;
    setError(null);
    if (!busy) setDraft('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, draft, status]);

  async function send(question: string, convId: string) {
    setBusy(true);
    setError(null);
    setDraft('');
    setStatus('Searching your documents…');
    activeRef.current = convId;
    const here = () => activeRef.current === convId;
    await askStream(convId, question, scope, {
      onUserMessage: (m) => here() && setMessages((ms) => [...ms, m]),
      onStatus: (st) => here() && setStatus(st),
      onToken: (t) => {
        if (!here()) return;
        setStatus(null);
        setDraft((d) => d + t);
      },
      onDone: (m) => {
        if (here()) setMessages((ms) => [...ms, m]);
        setDraft('');
        setStatus(null);
      },
      onError: (e) => {
        setError(e);
        setStatus(null);
      },
    }, undefined, personal);
    setBusy(false);
    onAnswered();
  }

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const q = input.trim();
    if (!q || busy) return;
    setInput('');
    let convId = conversationId;
    if (!convId) {
      try {
        convId = (await api<{ conversation: Conversation }>('/api/conversations', { method: 'POST' })).conversation.id;
        onCreated(convId);
      } catch (err) {
        setError((err as Error).message);
        return;
      }
    }
    await send(q, convId);
  }

  const empty = messages.length === 0 && !busy;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          {empty && (
            <div className="mt-16 text-center">
              <h1 className="text-2xl font-semibold tracking-tight">Ask your documents</h1>
              <p className="mx-auto mt-2 max-w-md text-sm text-slate-600">
                {readyCount === 0
                  ? processing
                    ? 'Your documents are being processed. You can ask as soon as one is ready.'
                    : 'Upload a document on the right to get started.'
                  : 'Every answer links to the passages it came from. If the answer isn’t in your documents, you’ll be told so instead of getting a guess.'}
              </p>
            </div>
          )}
          <div className="space-y-6">
            {messages.map((m) => (
              <MessageView key={m.id} m={m} onCite={onCite} currentVersionByDoc={currentVersionByDoc} />
            ))}
            {busy && (
              <div className="rounded-xl border border-slate-200 bg-white px-4 py-3">
                {status && (
                  <p className="flex items-center gap-2 text-sm text-slate-500">
                    <Loader2 size={14} className="animate-spin" /> {status}
                  </p>
                )}
                {draft && <AnswerContent content={draft} citations={[]} onCite={() => {}} />}
              </div>
            )}
            {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          </div>
          <div ref={bottomRef} />
        </div>
      </div>
      <form onSubmit={submit} className="border-t border-slate-200 bg-white px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            rows={1}
            placeholder={readyCount ? 'Ask a question about your documents…' : 'Upload a document first'}
            className="max-h-40 min-h-[42px] flex-1 resize-none rounded-xl border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100"
          />
          <Button type="submit" variant="primary" disabled={busy || !input.trim()} className="h-[42px] px-4" aria-label="Send">
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          </Button>
        </div>
        <p className="mx-auto mt-1.5 max-w-3xl text-[11px] text-slate-400">
          {scope ? `Searching ${scope.length} of ${readyCount} documents.` : `Searching all ${readyCount} documents.`} Answers can still be
          wrong: check the cited sources for important decisions.
        </p>
      </form>
    </div>
  );
}

function MessageView({
  m,
  onCite,
  currentVersionByDoc,
}: {
  m: Message;
  onCite: (c: Citation) => void;
  currentVersionByDoc: Map<string, number | undefined>;
}) {
  if (m.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-accent-600 px-4 py-2.5 text-sm whitespace-pre-wrap text-white">{m.content}</div>
      </div>
    );
  }
  if (m.status === 'redacted') {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-dashed border-slate-300 px-4 py-3 text-sm text-slate-500">
        <Ban size={15} /> {m.content}
      </div>
    );
  }
  if (m.status === 'not_found' || m.status === 'error') {
    return (
      <div className="flex gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700">
        <SearchX size={16} className="mt-0.5 shrink-0 text-slate-400" />
        <div>
          <p>{m.content}</p>
          {m.status === 'not_found' && (
            <p className="mt-1 text-xs text-slate-500">Try rephrasing, check that the right documents are selected, or upload the document that covers this.</p>
          )}
        </div>
      </div>
    );
  }
  const outdated = m.citations.filter((c) => {
    const cur = currentVersionByDoc.get(c.documentId);
    return cur !== undefined && cur !== c.version;
  });
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-3">
      {outdated.length > 0 && (
        <p className="mb-2 flex gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          Based on an older version of {[...new Set(outdated.map((c) => c.title))].join(', ')}, which has since been replaced. Ask again
          for an answer from the current version.
        </p>
      )}
      {m.status === 'unverified' && (
        <div className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle size={13} /> Verify before relying on this answer
          </p>
          <ul className="mt-1 list-disc pl-5">
            {m.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <AnswerContent content={m.content} citations={m.citations} onCite={onCite} />
      {m.citations.length > 0 && (
        <div className="mt-3 border-t border-slate-100 pt-2">
          <p className="mb-1.5 text-xs font-medium text-slate-500">Sources</p>
          <div className="flex flex-wrap gap-1.5">
            {m.citations.map((c) => (
              <button
                key={c.n}
                onClick={() => onCite(c)}
                className="flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200 px-2 py-1 text-left text-xs hover:border-accent-500 hover:bg-accent-50"
              >
                <span className="font-semibold text-accent-700">[{c.n}]</span>
                <span className="truncate">{c.title}</span>
                {pagesLabel(c) && <span className="shrink-0 text-slate-500">{pagesLabel(c)}</span>}
                {c.kind === 'table' && <span className="shrink-0 text-slate-400">table</span>}
              </button>
            ))}
          </div>
        </div>
      )}
      {m.status === 'ok' && m.warnings.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-amber-800">
          {m.warnings.map((w, i) => (
            <li key={i}>⚠ {w}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DeleteAccountModal({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Delete account?" onClose={onClose}>
      <p className="text-sm text-slate-700">
        This permanently deletes your account, every document and version, all extracted text and all chats. It cannot be undone.
      </p>
      <input
        type="password"
        placeholder="Confirm with your password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="mt-4 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
      />
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="danger"
          disabled={!password}
          onClick={async () => {
            try {
              await api('/api/auth/me', { method: 'DELETE', body: JSON.stringify({ password }) });
              setToken(null);
              onDeleted();
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        >
          Delete everything
        </Button>
      </div>
    </Modal>
  );
}
