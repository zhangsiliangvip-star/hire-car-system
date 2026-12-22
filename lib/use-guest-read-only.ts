"use client";

import { useEffect } from "react";

const mutationAction = /^(?:[+＋]?\s*)?(?:新增|新建|添加|创建|保存|删除|削除|移除|取消绑定|重置|设置新密码|设置密码|审核|驳回|批准|确认修改|确认删除|确认变更|确认保存|批量导入|导入|变更|更新|上传|切换|关闭空|撤销|重提|审批|合并|拆分|新規|追加|保存|削除|更新|編集完了)/;

export function useGuestReadOnly(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const guard = (root: ParentNode) => {
      root.querySelectorAll("button, dialog form input, dialog form select, dialog form textarea").forEach(node => {
        if (node instanceof HTMLButtonElement) {
          const label = `${node.getAttribute("aria-label") ?? ""} ${node.textContent ?? ""} ${node.title}`.trim();
          if (mutationAction.test(label) || node.type === "submit" && node.closest("dialog")) node.disabled = true;
        } else if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) {
          if (node.type !== "hidden" && node.type !== "button" && node.type !== "submit") node.disabled = true;
        }
      });
    };
    const main = document.querySelector("main");
    if (!main) return;
    guard(document);
    const observer = new MutationObserver(records => {
      if (records.some(record => record.type === "childList")) guard(document);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const prevent = (event: Event) => {
      if (event.target instanceof HTMLFormElement && event.target.closest("dialog")) event.preventDefault();
    };
    document.addEventListener("submit", prevent, true);
    return () => { observer.disconnect(); document.removeEventListener("submit", prevent, true); };
  }, [enabled]);
}
