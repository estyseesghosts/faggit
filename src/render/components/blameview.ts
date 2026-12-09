/** Blame view gutter + code. */
import type { Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { escapeRepoId } from '../../git/repo';
import type { BlameLine } from '../../git/blame';
import { avatar } from './common';
import { relTime, shortSha } from '../time';

/** Blame table. */
export function blameView(repo: Repo, lines: BlameLine[], ref: string): ReturnType<typeof html> {
  const base = `/${escapeRepoId(repo.id)}`;
  if (lines.length === 0) return html`<div class="box muted">No blame information.</div>`;
  const times = lines.map((l) => l.authorTime).filter((t) => t > 0);
  const minT = Math.min(...times); const maxT = Math.max(...times);
  const rows: Array<ReturnType<typeof html>> = [];
  let prevSha = '';
  lines.forEach((l, idx) => {
    const n = idx + 1;
    const isNewGroup = l.sha !== prevSha;
    prevSha = l.sha;
    const age = maxT > minT && l.authorTime > 0 ? Math.max(0, Math.min(9, Math.floor(((maxT - l.authorTime) / (maxT - minT)) * 10))) : 0;
    const priorPath = l.previous ? l.previous.split(' ').slice(1).join(' ') : '';
    const priorRef = l.sha && l.sha !== '0000000000000000000000000000000000000000' ? `${l.sha}^` : ref;
    const gutter = isNewGroup
      ? html`<td class="blamegutter"><div class="blamegroup">
<span class="agebar age-${age}" title="Age bucket ${age}"></span>
${avatar(l.authorEmail, l.author)}
<span class="blamesubject"><a href="${base}/-/commit/${l.sha}">${l.summary || shortSha(l.sha)}</a></span>
<span class="muted small"><time datetime="${new Date(l.authorTime * 1000).toISOString()}">${relTime(l.authorTime)}</time></span>
${priorPath ? html`<a class="btn small" href="${base}/-/blame/${encodeURIComponent(priorRef)}/${priorPath.split('/').map(encodeURIComponent).join('/')}" title="Blame prior version">prior</a>` : ''}
<code class="muted small">${shortSha(l.sha)}</code>
</div></td>`
      : html`<td class="blamegutter"></td>`;
    rows.push(html`<tr class="blamerow" id="L${n}">${gutter}<td class="lineno"><a href="#L${n}" data-line-link="${n}">${n}</a></td><td class="linecode" data-line="${n}">${l.content || ' '}</td></tr>`);
  });
  // Script-JSON payload: do not HTML-escape (script data is not entity-decoded); encode '<' as \u003c.
  const payload = JSON.stringify({ text: lines.map((l) => l.content).join('\n'), lang: '' }).replace(/</g, '\u003c');
  return html`<div class="blameview" data-lang=""><table class="codetable"><tbody>${rows}</tbody></table><script type="application/json" id="code-src">${raw(payload)}</script></div>`;
}
