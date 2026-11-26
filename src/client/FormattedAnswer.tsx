import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isSafeUrl } from './link-safety.ts';

export default function FormattedAnswer({ content }: { content: string }) {
  return (
    <div className="formatted-message">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => isSafeUrl(url) ? url : ''}
        components={{
          a: ({ href, children }) => href
            ? <a href={href} target="_blank" rel="noreferrer noopener nofollow">{children}</a>
            : <span>{children}</span>,
          img: ({ alt }) => alt ? <span>{alt}</span> : null,
          table: ({ children }) => (
            <div className="table-scroll" tabIndex={0} aria-label="Answer table">
              <table>{children}</table>
            </div>
          ),
        }}
      >{content}</Markdown>
    </div>
  );
}
