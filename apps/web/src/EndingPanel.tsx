/**
 * 《闭架》结局区：选择、二次确认、回看。
 *
 * 只渲染服务端下发的选项；选中后只展示对应 confirm，点确认按钮才调用 onEnding。
 * 选择状态只属于当前一步调查（ChatPanel 以 step 作 key 重挂组件）。
 */
import { useReducer, useRef } from "react";
import type { EndingChoice } from "./story-api.ts";
import {
  INITIAL_ENDING_PANEL,
  endingPanelReducer,
  findEndingChoice,
  type EndingCard,
} from "./ending-flow.ts";

export interface EndingPanelViewProps {
  choices: readonly EndingChoice[];
  selected: EndingChoice["id"] | null;
  submitting: boolean;
  disabled: boolean;
  achievement: EndingCard | null;
  onSelect: (choice: EndingChoice["id"]) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 无状态的展示层：测试可直接渲染“已选中某个选项”的确认态。 */
export function EndingPanelView({
  choices,
  selected,
  submitting,
  disabled,
  achievement,
  onSelect,
  onConfirm,
  onCancel,
}: EndingPanelViewProps) {
  const current = findEndingChoice(choices, selected);
  const locked = disabled || submitting;

  if (achievement) {
    return (
      <section
        className="ending-panel ending-finale"
        aria-label="结局回看"
        data-restored={achievement.restored ? "true" : "false"}
      >
        <span className="ending-kicker">
          {achievement.label ? (achievement.restored ? "结局回看" : "结局") : "已达成结局"}
        </span>
        {achievement.label && <h3>{achievement.label}</h3>}
        <p className="ending-reply">{achievement.reply}</p>
      </section>
    );
  }

  if (choices.length === 0) return null;

  return (
    <section className="ending-panel" role="group" aria-label="结局选择">
      <span className="ending-kicker">结局选择</span>
      <div className="ending-options">
        {choices.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={`btn ending-option${selected === entry.id ? " active" : ""}`}
            aria-pressed={selected === entry.id}
            disabled={locked}
            onClick={() => onSelect(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {current && (
        <div className="ending-confirm" role="group" aria-label="确认结局">
          <p className="ending-confirm-text" role="status">
            {current.confirm}
          </p>
          <div className="ending-confirm-actions">
            <button
              type="button"
              className="btn primary ending-confirm-submit"
              disabled={locked}
              onClick={onConfirm}
            >
              {submitting ? "正在提交…" : "确认提交"}
            </button>
            <button
              type="button"
              className="btn ghost ending-confirm-cancel"
              disabled={locked}
              onClick={() => onCancel()}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export interface EndingPanelProps {
  choices: readonly EndingChoice[];
  achievement: EndingCard | null;
  /** 对话/调查请求进行中：禁用所有结局操作。 */
  disabled: boolean;
  /** 只由确认按钮触发；返回 Promise 用于等待期间防连点。 */
  onEnding: (choice: EndingChoice["id"]) => Promise<unknown>;
}

export default function EndingPanel({ choices, achievement, disabled, onEnding }: EndingPanelProps) {
  const [state, dispatch] = useReducer(endingPanelReducer, INITIAL_ENDING_PANEL);
  const submitLock = useRef(false);
  const current = findEndingChoice(choices, state.selected);
  const locked = disabled || state.submitting;

  const confirm = () => {
    if (locked || submitLock.current || !current) return;
    submitLock.current = true;
    dispatch({ type: "confirm" });
    // 即使 onEnding 同步抛错或 Promise 被拒，也要释放本地锁，不能让按钮永久卡住。
    const release = () => {
      submitLock.current = false;
      dispatch({ type: "settle" });
    };
    Promise.resolve()
      .then(() => onEnding(current.id))
      .then(release, release);
  };

  return (
    <EndingPanelView
      choices={choices}
      selected={state.selected}
      submitting={state.submitting}
      disabled={disabled}
      achievement={achievement}
      onSelect={(id) => dispatch({ type: "select", id })}
      onConfirm={confirm}
      onCancel={() => dispatch({ type: "cancel" })}
    />
  );
}
