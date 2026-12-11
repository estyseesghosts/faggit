/** Blame view gutter + code. */
import type { Repo } from '../../context';
import { html, encodePath, scriptJson, type Html } from '../html';
import { escapeRepoId } from '../../git/repo';
import type { BlameLine } from '../../git/blame';
import { avatar, encodeRef } from './common';
import { codeTableRow } from './codeview';
import { shortSha, timeEl } from '../time';

/**
 * Blame table. `lang` is the hljs language for the file (empty = let the
 * client guess); it is threaded into both `data-lang` and the JSON payload
 * so client-side highlighting actually runs.
 */
export function blameView(repo: Repo, lines: BlameLine[], ref: string, lang = ''): Html {
  const base = `/${escapeRepoId(repo.id)}`;
  if (lines.length === 0) return html`<div class="box muted">No blame information.</div>`;
  const times = lines.map((l) => l.authorTime).filter((t) => t > 0);
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const rows: Html[] = [];
  let prevSha = '';
  lines.forEach((l, idx) => {
    const n = idx + 1;
    const isNewGroup = l.sha !== prevSha;
    prevSha = l.sha;
    const age = maxT > minT && l.authorTime > 0
      ? Math.max(0, Math.min(9, Math.floor(((maxT - l.authorTime) / (maxT - minT)) * 10)))
      : 0;
    const priorPath = l.previous ? l.previous.split(' ').slice(1).join(' ') : '';
    const priorRef = l.sha && l.sha !== '0000000000000000000000000000000000000000'
      ? `${l.sha}^`
      : ref;
    const gutter = isNewGroup
      ? html`<td class="blamegutter"><div class="blamegroup">
<span class="agebar age-${age}" title="Age bucket ${age}"></span>
${avatar(l.authorEmail, l.author)}
<span class="blamesubject">
<a href="${base}/-/commit/${l.sha}">${l.summary || shortSha(l.sha)}</a></span>
<span class="muted small">${timeEl(l.authorTime)}</span>
${priorPath ? html`<a class="btn small" title="Blame prior version"
href="${base}/-/blame/${encodeRef(priorRef)}/${encodePath(priorPath)}">prior</a>` : ''}
<code class="muted small">${shortSha(l.sha)}</code>
</div></td>`
      : html`<td class="blamegutter"></td>`;
    rows.push(codeTableRow(n, l.content, { rowClass: 'blamerow', gutter }));
  });
  const text = lines.map((l) => l.content).join('\n');
  return html`<div class="blameview" data-lang="${lang}"><table class="codetable">
<thead><tr><th scope="col">Commit</th><th scope="col">Line</th>
<th scope="col">Code</th></tr></thead>
<tbody>${rows}</tbody></table>
<script type="application/json" id="code-src">${scriptJson({ text, lang })}</script></div>`;
}
