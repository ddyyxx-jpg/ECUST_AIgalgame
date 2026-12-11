/**
 * 任务索引 HUD：只露当前一件和下一件。
 *
 * 不把 15 件一次摊开：玩家先看见"现在做什么"，再知道"下一件是什么"，
 * 避免把调查玩成任务清单。完整进度只给数字。
 */
import type { Task } from "./scenarios.ts";

export interface TaskHudProps {
  tasks: Task[];
  done: string[];
  open: boolean;
  notice: string | null;
  /** 最近一次任务的发现：留在面板里，8 秒提示消失后仍能读 */
  reveal: string | null;
  onToggle: () => void;
}

export default function TaskHud({ tasks, done, open, notice, reveal, onToggle }: TaskHudProps) {
  if (tasks.length === 0) return null;
  const current = tasks.find((task) => !done.includes(task.id)) ?? null;
  const index = current ? tasks.findIndex((task) => task.id === current.id) : -1;
  const next = index >= 0 ? tasks[index + 1] ?? null : null;
  const doneCount = done.filter((id) => tasks.some((task) => task.id === id)).length;
  const remaining = tasks.length - doneCount;

  return (
    <div className="task-hud">
      <button
        type="button"
        className="task-hud-btn"
        aria-expanded={open}
        onClick={onToggle}
        title={open ? "收起行动" : "打开行动"}
      >
        <span aria-hidden="true">▤</span> 行动
        <b>
          {doneCount}/{tasks.length}
        </b>
      </button>

      {notice && (
        <div className="task-complete-log" role="status">
          {notice}
        </div>
      )}

      {open && (
        <section className="task-panel" aria-label="当前行动">
          <div className="task-panel-head">
            <span>当前行动</span>
            <b>{doneCount}/{tasks.length}</b>
            <button type="button" className="task-close" onClick={onToggle} aria-label="收起行动">
              ×
            </button>
          </div>

          {current ? (
            <div className="task-current">
              <div className="task-current-head">
                <h3>{current.title}</h3>
              </div>
              <p className="task-place">{current.location}</p>
              <p className="task-detail">{current.detail}</p>
              {current.clue && (
                <p className="task-clue">
                  <span>已知线索：</span>
                  {current.clue}
                </p>
              )}
              <p className="task-reason">
                <span>为什么：</span>
                {current.reason}
              </p>
            </div>
          ) : (
            <div className="task-current">
              <h3>这一夜的事已经走完</h3>
              <p className="task-detail">名册已经交出去了。你可以在对话里继续问，或者离开。</p>
            </div>
          )}

          {next && (
            <p className="task-next">
              <span>下一件</span>
              {next.title}
            </p>
          )}

          {reveal && (
            <div className="task-reveal">
              <span>刚才发现</span>
              <p>{reveal}</p>
            </div>
          )}

          <p className="task-progress">
            已完成 {doneCount} 个行动 · 还剩 {remaining} 个
          </p>
        </section>
      )}
    </div>
  );
}
