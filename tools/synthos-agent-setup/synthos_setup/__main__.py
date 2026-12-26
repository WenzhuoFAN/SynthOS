"""Command-line and GUI entry point."""

import argparse
import os
import sys
from typing import Optional

from . import core


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Synthos Agent 配置工具")
    parser.add_argument("--cli", action="store_true", help="使用命令行模式")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--print-config", action="store_true", help="打印配置片段和环境变量说明")
    actions.add_argument("--dry-run", action="store_true", help="预览配置差异和环境变量设置方式")
    actions.add_argument("--write", action="store_true", help="先备份再写入配置")
    actions.add_argument("--test", action="store_true", help="向网关发起鉴权和响应测试")
    parser.add_argument("--agent", default="codex", help="agents.json 中的 Agent ID（默认 codex）")
    parser.add_argument("--base-url", default=core.BASE_URL, help="以 /v1 结尾的 HTTPS 网关地址")
    parser.add_argument("--model", default=core.DEFAULT_MODEL, help="模型 ID")
    parser.add_argument("--key", help="API Key，也可通过 Agent 的环境变量提供")
    parser.add_argument("--instructions-only", action="store_true", help="仅显示 Key 的手动设置说明")
    return parser


def _cli(args: argparse.Namespace, parser: argparse.ArgumentParser) -> int:
    if not (args.print_config or args.dry_run or args.write or args.test):
        parser.print_help()
        return 0
    agents = core.load_agents()
    if args.agent not in agents:
        raise ValueError(f"未知 Agent：{args.agent}。可选项：{', '.join(agents)}")
    agent = agents[args.agent]
    base_url = core.normalize_base_url(args.base_url)
    model = args.model.strip()
    if args.print_config:
        for config in agent.configFiles:
            print(core.writer_for(config)("", base_url, model), end="")
        print()
        print(core.env_instructions(env_var=agent.envVar))
        print(core.RELOAD_HINT)
    elif args.dry_run:
        changes = core.plan_config(agent, base_url, model)
        for change in changes:
            diff = change.diff()
            print(core.redact_keys(diff or f"无配置改动：{change.path}"))
        print(core.env_instructions(env_var=agent.envVar))
        if args.instructions_only:
            print("仅显示手动设置说明。")
    else:
        key = args.key if args.key is not None else os.environ.get(agent.envVar, "")
        if not key.strip():
            raise ValueError(f"请通过 --key 或环境变量 {agent.envVar} 提供 API Key。")
        if args.test:
            result = core.test_connectivity(base_url, key, model)
            print(core.connectivity_text(result))
            return 0 if result.ok else 1
        for message in core.write_configuration(agent, base_url, model, key, not args.instructions_only):
            print(core.redact_keys(message))
    return 0


def main(argv: Optional[list[str]] = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    try:
        if args.cli or args.print_config or args.dry_run or args.write or args.test:
            return _cli(args, parser)
        try:
            from .gui import run_gui
        except ImportError:
            parser.print_help()
            return 0
        if not run_gui():
            parser.print_help()
        return 0
    except (OSError, TypeError, ValueError) as error:
        print(f"操作失败：{core.redact_keys(str(error))}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
