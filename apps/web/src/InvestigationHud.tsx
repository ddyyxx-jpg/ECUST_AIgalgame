import type { Investigation } from "./story-api.ts";

/** 超过这个字数的单条记录折叠展示：长记录不撑爆面板，展开后完整可读。 */
const LONG_ENTRY_CHARS = 80;

function EntryText({ text }: { text: string }) {
  if (text.length <= LONG_ENTRY_CHARS) return <p className="investigation-entry">{text}</p>;
  return (
    <details className="investigation-entry-more">
      <summary>展开全文（共 {text.length} 字）</summary>
      <p className="investigation-entry">{text}</p>
    </details>
  );
}

/**
 * 调查手记回看。
 *
 * 只渲染服务端 Investigation 视图里已有的字段（completed/total、briefing、current、
 * journal），不推断隐藏进度：最新记录取 journal 末条，更早记录是其前缀，原样展示。
 * 结束态（current === null）把手记完整保留，且末条只渲染一次（旧实现会重复一条）。
 */
export default function InvestigationHud({ view }: { view: Investigation }) {
  // 用局部常量收窄：current === null 是结束态，View 里没有隐藏字段可推断。
  const current = view.current;
  const latest = view.journal.at(-1);
  const earlier = view.journal.slice(0, -1);
  return (
    <section className={`investigation-hud${current === null ? " investigation-hud-ended" : ""}`} aria-label="调查进度">
      <div className="investigation-heading">
        <strong>{current === null ? "调查结束" : current.title}</strong>
        <span className="investigation-count">{view.completed}/{view.total}</span>
      </div>
      {current === null ? (
        <p className="investigation-done-note">调查已结束，完整手记见下。</p>
      ) : (
        <>
          <p className="investigation-detail">{current.detail}</p>
          <dl className="investigation-fields">
            <div><dt>目标</dt><dd>{view.briefing.objective}</dd></div>
            <div><dt>地点</dt><dd>{current.location}</dd></div>
            <div><dt>提示</dt><dd>{current.clue}</dd></div>
            {current.target && <div><dt>对象</dt><dd>{current.target}</dd></div>}
          </dl>
        </>
      )}
      <details className="investigation-briefing">
        <summary>案件简报</summary>
        <p>{view.briefing.identity}</p>
        <p>{view.briefing.situation}</p>
        <p>{view.briefing.objective}</p>
      </details>
      <div className="investigation-journal">
        <details className="investigation-latest" open>
          <summary>最新记录</summary>
          {latest === undefined
            ? <p className="investigation-empty muted">还没有记录。</p>
            : <EntryText text={latest} />}
        </details>
        {earlier.length > 0 && (
          <details className="investigation-earlier">
            <summary>更早记录（{earlier.length}）</summary>
            <ol>
              {earlier.map((entry, index) => <li key={index}><EntryText text={entry} /></li>)}
            </ol>
          </details>
        )}
      </div>
    </section>
  );
}
