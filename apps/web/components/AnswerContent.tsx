'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Citation } from '@/lib/api';

/**
 * Renders an answer as Markdown (raw HTML is never rendered) and turns [n]
 * markers into clickable source chips.
 */
export function AnswerContent({
  content,
  citations,
  onCite,
}: {
  content: string;
  citations: Citation[];
  onCite: (c: Citation) => void;
}) {
  const byN = new Map(citations.map((c) => [c.n, c]));
  const withLinks = content.replace(/\[(\d{1,2})\](?!\()/g, (m, n) => (byN.has(Number(n)) ? `[${n}](#cite-${n})` : m));
  return (
    <div className="prose-answer text-[15px] text-slate-800">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            const m = href?.match(/^#cite-(\d+)$/);
            const c = m ? byN.get(Number(m[1])) : undefined;
            if (c) {
              return (
                <button
                  type="button"
                  onClick={() => onCite(c)}
                  title={`${c.title}${c.pageStart ? `, page ${c.pageStart}` : ''}`}
                  className="mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-accent-100 px-1 align-text-top text-[11px] font-semibold text-accent-700 hover:bg-accent-500 hover:text-white"
                >
                  {children}
                </button>
              );
            }
            return (
              <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-accent-600 underline">
                {children}
              </a>
            );
          },
          img: () => null,
        }}
      >
        {withLinks}
      </ReactMarkdown>
    </div>
  );
}

export function SourceText({ citation }: { citation: Citation }) {
  if (citation.kind === 'table') {
    // Table chunks are stored as "Table: caption\n| h | h |\n| --- |...": render as a real table.
    const [first, ...rest] = citation.snippet.split('\n');
    return (
      <div className="source-table overflow-x-auto">
        <p className="mb-1 text-xs font-medium text-slate-500">{first}</p>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          // Document text is untrusted: an image would make the browser contact a server the
          // document's author chose (a tracking pixel), and a link could lead anywhere. Show both as text.
          components={{
            img: ({ alt, src }) => <span>{`[image: ${alt || (typeof src === 'string' ? src : '')}]`}</span>,
            a: ({ children }) => <span>{children}</span>,
          }}
        >
          {rest.join('\n')}
        </ReactMarkdown>
      </div>
    );
  }
  return <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">{citation.snippet}</p>;
}
