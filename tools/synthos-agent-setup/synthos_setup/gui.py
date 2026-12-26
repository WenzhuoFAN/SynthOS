"""Tk interface for Synthos Agent Setup."""

import os
from queue import Empty, Queue
from threading import Thread
import tkinter as tk
from tkinter import ttk
from typing import Callable

from . import core


PRIVACY = (
    "不做任何遥测或数据上报。Key 只写入本机用户环境变量 / shell 配置，"
    "config.toml 仅引用变量名。\n"
    "仅在点击「测试连通性」时向 Synthos 网关发起一次最小鉴权测试（查询模型，通过后发送一条 ping）。"
    "写入前自动备份为带时间戳的 .bak。不向项目目录写入明文 Key。源码开源可查。"
)


class SetupWindow:
    def __init__(self, root: tk.Tk, agents: dict[str, core.Agent]) -> None:
        self.root = root
        self.agents = list(agents.values())
        self.key = tk.StringVar(root)
        self.base_url = tk.StringVar(root, value=core.BASE_URL)
        self.model = tk.StringVar(root, value=core.DEFAULT_MODEL)
        self.save_key = tk.BooleanVar(root, value=True)
        self.show_key = tk.BooleanVar(root)
        self.status = tk.StringVar(root, value="就绪")
        self.root.title("Synthos Agent 配置工具")
        self.root.minsize(620, 525)
        self.root.geometry("760x620")
        self.root.columnconfigure(0, weight=1)
        self.root.rowconfigure(0, weight=1)

        content = ttk.Frame(root, padding=16)
        content.grid(sticky="nsew")
        content.columnconfigure(0, weight=1)
        content.rowconfigure(3, weight=1)

        privacy = ttk.LabelFrame(content, text="安全与隐私", padding=10)
        privacy.grid(sticky="ew")
        summary = ttk.Label(privacy, text=PRIVACY, justify="left")
        summary.pack(fill="x")
        privacy.bind("<Configure>", lambda event: summary.configure(wraplength=max(300, event.width - 23)))

        form = ttk.Frame(content, padding=(0, 12))
        form.grid(sticky="ew")
        form.columnconfigure(1, weight=1)
        ttk.Label(form, text="Agent").grid(row=0, column=0, sticky="w", padx=(0, 12), pady=4)
        self.agent_box = ttk.Combobox(form, values=[agent.name for agent in self.agents], state="readonly")
        self.agent_box.grid(row=0, column=1, columnspan=2, sticky="ew", pady=4)
        self.agent_box.current(list(agents).index("codex"))

        ttk.Label(form, text="API Key").grid(row=1, column=0, sticky="w", pady=4)
        self.key_entry = ttk.Entry(form, textvariable=self.key, show="•")
        self.key_entry.grid(row=1, column=1, sticky="ew", pady=4)
        ttk.Checkbutton(form, text="显示", variable=self.show_key, command=self._toggle_key).grid(
            row=1, column=2, sticky="w", padx=(8, 0),
        )
        ttk.Label(form, text="Base URL").grid(row=2, column=0, sticky="w", pady=4)
        ttk.Entry(form, textvariable=self.base_url).grid(row=2, column=1, columnspan=2, sticky="ew", pady=4)
        ttk.Label(form, text="模型").grid(row=3, column=0, sticky="w", pady=4)
        ttk.Combobox(form, textvariable=self.model, values=core.MODELS, state="readonly").grid(
            row=3, column=1, columnspan=2, sticky="ew", pady=4,
        )
        ttk.Checkbutton(form, text="同时把 Key 写入用户环境变量", variable=self.save_key).grid(
            row=4, column=1, columnspan=2, sticky="w", pady=(6, 0),
        )

        actions = ttk.Frame(content)
        actions.grid(sticky="ew", pady=(0, 12))
        self.buttons = []
        for label, handler in (
            ("检测环境", self._detect), ("预览改动", self._preview),
            ("写入配置", self._write), ("测试连通性", self._test),
        ):
            button = ttk.Button(actions, text=label, command=handler)
            button.pack(side="left", padx=(0, 6))
            self.buttons.append(button)

        log_frame = ttk.LabelFrame(content, text="操作记录", padding=8)
        log_frame.grid(sticky="nsew")
        self.log = self._text_area(log_frame, wrap="word")
        ttk.Label(content, textvariable=self.status).grid(sticky="w", pady=(8, 0))
        self._append(core.RELOAD_HINT)

    @property
    def agent(self) -> core.Agent:
        return self.agents[self.agent_box.current()]

    def _toggle_key(self) -> None:
        self.key_entry.configure(show="" if self.show_key.get() else "•")

    @staticmethod
    def _text_area(parent: ttk.Frame, wrap: str) -> tk.Text:
        text = tk.Text(parent, wrap=wrap, height=10, state="disabled", borderwidth=0, padx=6, pady=4)
        parent.columnconfigure(0, weight=1)
        parent.rowconfigure(0, weight=1)
        text.grid(row=0, column=0, sticky="nsew")
        vertical = ttk.Scrollbar(parent, orient="vertical", command=text.yview)
        vertical.grid(row=0, column=1, sticky="ns")
        text.configure(yscrollcommand=vertical.set)
        if wrap == "none":
            horizontal = ttk.Scrollbar(parent, orient="horizontal", command=text.xview)
            horizontal.grid(row=1, column=0, sticky="ew")
            text.configure(xscrollcommand=horizontal.set)
        return text

    def _append(self, message: str) -> None:
        self.log.configure(state="normal")
        self.log.insert("end", core.redact_keys(message) + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def _background(
        self,
        label: str,
        work: Callable[[Callable[[str], None]], None],
        display: Callable[[str], None],
        *,
        finish_on_close: bool = False,
    ) -> None:
        queue: Queue = Queue()
        self.status.set(f"{label}进行中…")
        for button in self.buttons:
            button.state(["disabled"])

        def run() -> None:
            try:
                work(lambda message: queue.put(("message", message)))
            except Exception as error:
                queue.put(("error", f"{label}失败：{error}"))
            finally:
                queue.put(("done", ""))

        def poll() -> None:
            try:
                while True:
                    event, message = queue.get_nowait()
                    if event == "done":
                        self.status.set("就绪")
                        for button in self.buttons:
                            button.state(["!disabled"])
                        return
                    if event == "message":
                        display(message)
                    else:
                        self._append(message)
            except Empty:
                self.root.after(50, poll)

        Thread(target=run, daemon=not finish_on_close).start()
        self.root.after(50, poll)

    def _detect(self) -> None:
        agent = self.agent

        def work(report: Callable[[str], None]) -> None:
            detection = core.detect(agent)
            settings = core.inspect_vscode_settings()
            state = "已找到" if settings.exists else "未找到"
            report("\n".join((*detection.messages, f"{state} VS Code 用户设置：{settings.path}", settings.hint)))

        self._background("检测环境", work, self._append)

    def _preview(self) -> None:
        agent, base_url, model = self.agent, self.base_url.get(), self.model.get()
        save_key = self.save_key.get()

        def work(report: Callable[[str], None]) -> None:
            changes = core.plan_config(agent, base_url, model)
            preview = [change.diff() or f"无配置改动：{change.path}" for change in changes]
            mode = "写入用户环境变量" if save_key else "仅显示手动设置说明"
            preview += [f"API Key 设置方式：{mode}", core.env_instructions(env_var=agent.envVar)]
            report("\n\n".join(preview))

        self._background("预览改动", work, self._show_preview)

    def _show_preview(self, message: str) -> None:
        dialog = tk.Toplevel(self.root)
        dialog.title("预览改动")
        dialog.transient(self.root)
        dialog.geometry("760x430")
        dialog.columnconfigure(0, weight=1)
        dialog.rowconfigure(0, weight=1)
        frame = ttk.Frame(dialog, padding=12)
        frame.grid(sticky="nsew")
        text = self._text_area(frame, wrap="none")
        text.configure(state="normal")
        text.insert("1.0", core.redact_keys(message))
        text.configure(state="disabled")
        ttk.Button(dialog, text="关闭", command=dialog.destroy).grid(row=1, pady=(0, 10))
        dialog.bind("<Escape>", lambda _event: dialog.destroy())

    def _inputs(self) -> tuple[core.Agent, str, str, str]:
        agent = self.agent
        key = self.key.get() or os.environ.get(agent.envVar, "")
        return agent, self.base_url.get(), self.model.get(), key

    def _write(self) -> None:
        agent, base_url, model, key = self._inputs()
        save_key = self.save_key.get()

        def work(report: Callable[[str], None]) -> None:
            for message in core.write_configuration(agent, base_url, model, key, save_key):
                report(message)

        self._background("写入配置", work, self._append, finish_on_close=True)

    def _test(self) -> None:
        _, base_url, model, key = self._inputs()

        def work(report: Callable[[str], None]) -> None:
            report(core.connectivity_text(core.test_connectivity(base_url, key, model)))

        self._background("测试连通性", work, self._append)


def run_gui() -> bool:
    try:
        root = tk.Tk()
    except tk.TclError:
        return False
    try:
        SetupWindow(root, core.load_agents())
    except Exception:
        root.destroy()
        raise
    root.mainloop()
    return True
