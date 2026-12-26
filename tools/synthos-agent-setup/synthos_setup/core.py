"""Local configuration and explicit gateway checks."""

import difflib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime
from http.client import HTTPException
from pathlib import Path
from typing import Callable, Iterator, Mapping, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

try:
    import tomllib
except ImportError:  # Python 3.9 and 3.10
    tomllib = None

BASE_URL = "https://synthos.example.invalid/v1"
DEFAULT_MODEL = "gpt-6.2-sol"
MODELS = ("gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna")
PROVIDER_ID = "synthos"
ENV_VAR = "SYNTHOS_API_KEY"
WIRE_API = "responses"
RELOAD_HINT = "VS Code：命令面板 → Developer: Reload Window"
RC_START = "# >>> synthos agent setup >>>"
RC_END = "# <<< synthos agent setup <<<"
ERROR_GUIDE = {
    401: "API Key 填错、含多余空格，或环境变量未生效（需重启终端 / VS Code）",
    402: "账户余额或套餐额度已用完，请在 Synthos 头像菜单打开「升级套餐 / 充值」",
    403: "Key 未开通开发者 API 权限、已停用，或试用账号请求了不可用的模型",
    404: "Base URL 漏写 /v1、多了尾斜杠，或模型名不在 Synthos 列表中",
    429: "触发单 Key 并发（2）或每分钟请求（20 RPM）上限，请降低 Agent 并发或稍后重试",
    500: "网关或上游暂时异常，或单步耗时过长，请稍后重试；持续出现请把 x-request-id 发给管理员",
    "timeout": "网关或上游暂时异常，或单步耗时过长，请稍后重试；持续出现请把 x-request-id 发给管理员",
    "network": "无法连接 Synthos 网关，请检查网络或代理设置",
}

_KEY = re.compile(r"sk-[A-Za-z0-9_-]+")
_KEY_IN_TEXT = re.compile(r"(?<![A-Za-z0-9_-])" + _KEY.pattern)
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_TOML_KEY = r"""(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')"""
_ASSIGNMENT = re.compile(rf"^(\s*)({_TOML_KEY})\s*=\s*")
_TABLE = re.compile(rf"^\s*\[\s*({_TOML_KEY}(?:\s*\.\s*{_TOML_KEY})*)\s*\]\s*(?:#.*)?$")
_ARRAY_TABLE = re.compile(rf"^\s*\[\[\s*({_TOML_KEY}(?:\s*\.\s*{_TOML_KEY})*)\s*\]\]\s*(?:#.*)?$")


@dataclass(frozen=True)
class ConfigFile:
    path: str
    format: str
    writer: str


@dataclass(frozen=True)
class Agent:
    id: str
    name: str
    cli: str
    vscodeExtension: str
    configFiles: tuple[ConfigFile, ...]
    envVar: str
    docsUrl: str
    installHint: str


def load_agents(path: Optional[Path] = None) -> dict[str, Agent]:
    registry_path = path if path is not None else Path(__file__).resolve().parent.parent / "agents.json"
    agents = {}
    for item in json.loads(registry_path.read_text(encoding="utf-8")):
        fields = dict(item)
        fields["configFiles"] = tuple(ConfigFile(**entry) for entry in fields["configFiles"])
        agent = Agent(**fields)
        if agent.id in agents:
            raise ValueError(f"agents.json 中存在重复的 Agent ID：{agent.id}")
        agents[agent.id] = agent
    return agents


def normalize_base_url(base_url: str) -> str:
    url = base_url.strip().rstrip("/")
    error = "Base URL 必须是 HTTPS 地址，以 /v1 结尾，例如 https://synthos.example.invalid/v1。"
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise ValueError(error) from None
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or port == 0
        or not parts.path.endswith("/v1")
        or any(char in url for char in "?#\\")
        or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in url)
    ):
        raise ValueError(error)
    return parts.geturl()


def validate_key(key: str) -> str:
    cleaned = key.strip()
    if not _KEY.fullmatch(cleaned):
        raise ValueError("API Key 必须以 sk- 开头，后接字母、数字、下划线或短横线，且不能有内部空白。")
    return cleaned


def mask_key(key: str) -> str:
    cleaned = key.strip()
    if _KEY.fullmatch(cleaned) and len(cleaned) > len("sk-") + 4:
        return "sk-****" + cleaned[-4:]
    return "sk-****"


def redact_keys(text: str) -> str:
    return _KEY_IN_TEXT.sub(lambda match: mask_key(match.group()), text)


def codex_home(
    env: Optional[Mapping[str, str]] = None, home: Optional[Path] = None
) -> Path:
    env = os.environ if env is None else env
    home = Path.home() if home is None else Path(home)
    configured = env.get("CODEX_HOME")
    return _expand_home(configured, home) if configured else home / ".codex"


def _expand_home(value: str, home: Path) -> Path:
    if value == "~":
        return home
    if value.startswith(("~/", "~\\")):
        return home / value[2:]
    return Path(value)


def vscode_settings_path(
    platform: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
    home: Optional[Path] = None,
) -> Path:
    platform = sys.platform if platform is None else platform
    env = os.environ if env is None else env
    home = Path.home() if home is None else Path(home)
    if platform == "win32":
        appdata = env.get("APPDATA")
        root = Path(appdata) if appdata else home / "AppData" / "Roaming"
    elif platform == "darwin":
        root = home / "Library" / "Application Support"
    else:
        root = home / ".config"
    return root / "Code" / "User" / "settings.json"


@dataclass(frozen=True)
class VSCodeSettings:
    path: Path
    exists: bool
    hint: str


def inspect_vscode_settings(
    platform: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
    home: Optional[Path] = None,
) -> VSCodeSettings:
    path = vscode_settings_path(platform, env, home)
    config = codex_home(env, home) / "config.toml"
    hint = f"Codex 扩展读取 ~/.codex/config.toml（当前路径：{config}）。\n{RELOAD_HINT}"
    return VSCodeSettings(path, path.is_file(), hint)


def backup(path: Path) -> Path:
    path = Path(path)
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    index = 0
    while True:
        suffix = f"-{index}" if index else ""
        destination = path.with_name(f"{path.name}.{timestamp}{suffix}.bak")
        try:
            fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
        except FileExistsError:
            index += 1
            continue
        try:
            shutil.copy2(path, destination)
        except BaseException:
            destination.unlink()
            raise
        return destination


def _read_text(path: Path) -> Optional[str]:
    try:
        with path.open(encoding="utf-8", newline="") as file:
            return file.read()
    except FileNotFoundError:
        return None


def _atomic_write(path: Path, content: str, original: Optional[str]) -> Optional[Path]:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    temporary = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as file:
            file.write(content)
        if _read_text(path) != original:
            raise ValueError(f"文件在准备写入后发生变化，请重试：{path}")
        saved = None
        if original is not None:
            temporary.chmod(stat.S_IMODE(path.stat().st_mode))
            saved = backup(path)
        os.replace(temporary, path)
        return saved
    finally:
        temporary.unlink(missing_ok=True)


def _newline(text: str) -> str:
    match = re.search(r"\r?\n", text)
    return match.group() if match else "\n"


def _toml_key(token: str) -> str:
    if token.startswith("'"):
        return token[1:-1]
    if token.startswith('"'):
        try:
            return json.loads(token)
        except ValueError:
            return token
    return token


@dataclass
class _TomlScan:
    quote: str = ""
    nesting: int = 0

    @property
    def at_statement_start(self) -> bool:
        return not self.quote and self.nesting == 0

    def scan_line(self, line: str) -> Optional[int]:
        """Track strings and containers, returning the position of an unquoted comment."""
        index = 0
        while index < len(line):
            char = line[index]
            if self.quote:
                if char == "\\" and self.quote.startswith('"'):
                    index += 2
                    continue
                if line.startswith(self.quote, index):
                    width = len(self.quote)
                    index += width
                    if width == 3:
                        while index < len(line) and line[index] == char:
                            index += 1
                    self.quote = ""
                    continue
            elif char in "\"'":
                self.quote = char * 3 if line.startswith(char * 3, index) else char
                index += len(self.quote)
                continue
            elif char == "#":
                return index
            elif char in "[{":
                self.nesting += 1
            elif char in "]}":
                self.nesting -= 1
            index += 1
        return None


def _toml_string(value: str) -> str:
    # JSON's DEL escape is also valid in TOML.
    return json.dumps(value, ensure_ascii=False).replace("\x7f", r"\u007f")


def _provider_fields(base_url: str) -> dict[str, str]:
    return {"name": "Synthos", "base_url": base_url, "env_key": ENV_VAR, "wire_api": WIRE_API}


def merge_codex_toml(existing_text: str, base_url: str, model: str) -> str:
    url = normalize_base_url(base_url)
    if not model.strip():
        raise ValueError("请选择或填写模型。")
    newline = _newline(existing_text)
    model_fields = {"model": model, "model_provider": PROVIDER_ID}
    provider_fields = _provider_fields(url)
    provider_lines = [f"[model_providers.{PROVIDER_ID}]"]
    provider_lines.extend(f"{key} = {_toml_string(value)}" for key, value in provider_fields.items())
    sections = []
    replacements = []
    found_fields = set()
    lines = re.findall(r"[^\n]*\n|[^\n]+$", existing_text)
    scan = _TomlScan()
    pending = None

    for index, line in enumerate(lines):
        content = line.rstrip("\r\n")
        if scan.at_statement_start:
            header = _TABLE.fullmatch(content) or _ARRAY_TABLE.fullmatch(content)
            if header:
                keys = tuple(_toml_key(part.group()) for part in re.finditer(_TOML_KEY, header[1]))
                is_provider = keys == ("model_providers", PROVIDER_ID) and _TABLE.fullmatch(content)
                sections.append((index, bool(is_provider)))
                continue
            if not sections:
                assignment = _ASSIGNMENT.match(content)
                if assignment:
                    key = _toml_key(assignment[2])
                    if key in model_fields:
                        found_fields.add(key)
                        value = _toml_string(model_fields[key])
                        pending = (index, f"{content[:assignment.end()]}{value}")
        comment = scan.scan_line(content)
        if pending and scan.at_statement_start:
            start, replacement = pending
            trailing = content[:comment].rstrip(" \t") if comment is not None else content.rstrip(" \t")
            suffix = content[len(trailing):] + line[len(content):]
            replacements.append((start, index + 1, replacement + suffix))
            pending = None

    def insert_block(index: int, block: str) -> None:
        prefix = ""
        if index and not lines[index - 1].endswith(("\n", "\r")):
            prefix = newline
        replacements.append((index, index, prefix + block))

    first_section = sections[0][0] if sections else len(lines)
    missing = [f"{key} = {_toml_string(value)}" for key, value in model_fields.items() if key not in found_fields]
    if missing and first_section < len(lines):
        insert_block(first_section, newline.join(missing) + newline * 2)

    provider_found = False
    for position, (start, is_provider) in enumerate(sections):
        if not is_provider:
            continue
        end = sections[position + 1][0] if position + 1 < len(sections) else len(lines)
        # Keep section separators and comments introducing the next section.
        while end > start + 1 and (not lines[end - 1].strip() or lines[end - 1].lstrip().startswith("#")):
            end -= 1
        block = newline.join(provider_lines) + newline if not provider_found else ""
        replacements.append((start, end, block))
        provider_found = True
    if not provider_found:
        if missing and first_section == len(lines):
            provider_lines = [*missing, "", *provider_lines]
            separator = ""
        else:
            separator = newline if lines and lines[-1].strip() else ""
        insert_block(len(lines), separator + newline.join(provider_lines) + newline)

    output = []
    previous = 0
    for start, end, replacement in sorted(replacements, key=lambda item: (item[0], item[1])):
        output.extend(lines[previous:start])
        output.append(replacement)
        previous = end
    output.extend(lines[previous:])
    result = "".join(output)
    if tomllib is not None:
        try:
            parsed = tomllib.loads(result)
        except ValueError as error:
            raise ValueError("合并后的 Codex 配置无法解析，请检查现有 TOML 的语法。") from error
        provider = parsed.get("model_providers", {}).get(PROVIDER_ID)
        if parsed.get("model") != model or parsed.get("model_provider") != PROVIDER_ID or provider != provider_fields:
            raise ValueError("合并后的 Codex 配置未通过模型和 Synthos 提供方校验。")
    return result


WRITERS: dict[str, Callable[[str, str, str], str]] = {"codex_toml": merge_codex_toml}


def writer_for(config: ConfigFile) -> Callable[[str, str, str], str]:
    try:
        return WRITERS[config.writer]
    except KeyError:
        raise ValueError(f"未知配置写入器：{config.writer}（{config.path}）") from None


@dataclass(frozen=True)
class ConfigChange:
    path: Path
    original: Optional[str]
    updated: str

    def diff(self) -> str:
        diff = difflib.unified_diff(
            (self.original or "").splitlines(keepends=True),
            self.updated.splitlines(keepends=True),
            fromfile=str(self.path) if self.original is not None else "/dev/null",
            tofile=str(self.path),
        )
        return "".join(
            line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
            for line in diff
        ).rstrip("\n")

    def write(self) -> Optional[Path]:
        if self.original == self.updated:
            return None
        return _atomic_write(self.path, self.updated, self.original)


def plan_config(
    agent: Agent,
    base_url: str,
    model: str,
    env: Optional[Mapping[str, str]] = None,
    home: Optional[Path] = None,
) -> list[ConfigChange]:
    home = Path.home() if home is None else Path(home)
    changes = []
    for config in agent.configFiles:
        writer = writer_for(config)
        if config.writer == "codex_toml" and agent.envVar != ENV_VAR:
            raise ValueError(f"codex_toml 写入器需要环境变量 {ENV_VAR}。")
        if config.path.startswith("~/.codex/"):
            path = codex_home(env, home) / config.path[len("~/.codex/"):]
        else:
            path = _expand_home(config.path, home)
        path = path.resolve()
        if path == vscode_settings_path(env=env, home=home).resolve():
            raise ValueError("禁止写入 VS Code 的 settings.json。")
        original = _read_text(path)
        changes.append(ConfigChange(path, original, writer(original or "", base_url, model)))
    return changes


def _env_name(env_var: str) -> str:
    if not _ENV_NAME.fullmatch(env_var):
        raise ValueError("agents.json 中的环境变量名无效。")
    return env_var


def env_targets(home: Optional[Path] = None) -> list[Path]:
    home = Path.home() if home is None else Path(home)
    targets = [home / ".zshrc"]
    profile = home / ".bash_profile"
    if profile.is_file():
        targets.append(profile)
    return targets


def env_instructions(
    platform: Optional[str] = None,
    env_var: str = ENV_VAR,
    home: Optional[Path] = None,
) -> str:
    platform = sys.platform if platform is None else platform
    name = _env_name(env_var)
    if platform == "win32":
        return f'在终端运行 setx {name} "你的 API Key"，然后重新打开终端和 VS Code。'
    targets = "、".join(str(path) for path in env_targets(home))
    text = (
        f"将 export {name}='你的 API Key' 写入所用 shell 的配置文件。"
        f"本工具的写入目标为 {targets}。写入后请重新打开终端。"
    )
    if platform == "darwin":
        text += (
            f'\n若从 Dock 或 Finder 启动 VS Code，请在已加载变量的终端运行 '
            f'launchctl setenv {name} "${name}"，然后完全退出并重开 VS Code。'
            "\n重新登录 macOS 后，需再次运行 launchctl 命令。"
        )
    else:
        text += "\n从已加载变量的终端启动 VS Code，使扩展继承该变量。"
    return text


def guard_key_path(
    path: Path, home: Optional[Path] = None, platform: Optional[str] = None,
) -> None:
    home = (Path.home() if home is None else Path(home)).absolute()
    path = Path(path).absolute()
    resolved = path.resolve()
    if resolved == vscode_settings_path(platform=platform, home=home).resolve():
        raise ValueError("禁止向 VS Code 的 settings.json 写入 API Key。")
    home_rc_files = {home / ".zshrc", home / ".bash_profile"}
    if path in home_rc_files and resolved == home.resolve() / path.name:
        return
    for location in (path, resolved):
        if any(os.path.lexists(parent / ".git") for parent in location.parents):
            raise ValueError(f"拒绝把 API Key 写入 Git 工作树内的文件：{path}")


def _merge_rc(existing: str, env_var: str, key: str) -> str:
    newline = _newline(existing)
    block = newline.join((RC_START, f"export {env_var}='{key}'", RC_END)) + newline
    markers = re.compile(rf"(?m)^({re.escape(RC_START)}|{re.escape(RC_END)})[ \t]*\r?$")
    pairs = []
    start = None
    for marker in markers.finditer(existing):
        if marker[1] == RC_START and start is None:
            start = marker.start()
        elif marker[1] == RC_END and start is not None:
            end = marker.end()
            if existing[end:end + 1] == "\n":
                end += 1
            pairs.append((start, end))
            start = None
        else:
            raise ValueError("Shell 配置中的 Synthos 标记不完整，请修复标记后重试。")
    if start is not None:
        raise ValueError("Shell 配置中的 Synthos 标记不完整，请修复标记后重试。")
    if not pairs:
        separator = newline if existing and not existing.endswith("\n") else ""
        return existing + separator + block
    result = []
    previous = 0
    for index, (start, end) in enumerate(pairs):
        result.append(existing[previous:start])
        if index == 0:
            result.append(block)
        previous = end
    result.append(existing[previous:])
    return "".join(result)


def _run(command: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=10,
        shell=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
    )


@dataclass(frozen=True)
class EnvWriteResult:
    instructions: str
    backups: tuple[Path, ...] = ()


def persist_api_key(
    key: str,
    platform: Optional[str] = None,
    home: Optional[Path] = None,
    env_var: str = ENV_VAR,
) -> EnvWriteResult:
    key = validate_key(key)
    name = _env_name(env_var)
    platform = sys.platform if platform is None else platform
    if platform == "win32":
        # setx silently truncates values longer than 1024 characters.
        if len(key) > 1024:
            raise ValueError("API Key 超过 Windows setx 的 1024 字符上限。")
        try:
            result = _run(["setx", name, key])
        except (OSError, subprocess.SubprocessError):
            raise ValueError("无法运行 Windows setx，请按手动说明设置环境变量。") from None
        if result.returncode:
            raise ValueError("Windows setx 写入失败，请按手动说明设置环境变量。")
        return EnvWriteResult(f"已设置用户环境变量 {name}。请重新打开终端和 VS Code。")

    updates = {}
    for target in env_targets(home):
        guard_key_path(target, home, platform)
        path = target.resolve()
        original = _read_text(path)
        updates[path] = (original, _merge_rc(original or "", name, key))
    backups = []
    for path, (original, updated) in updates.items():
        if original != updated:
            saved = _atomic_write(path, updated, original)
            if saved is not None:
                backups.append(saved)
    instructions = f"已配置 {name}。\n" + env_instructions(platform, name, home)
    return EnvWriteResult(instructions, tuple(backups))


def write_configuration(
    agent: Agent, base_url: str, model: str, key: str, save_key: bool,
) -> Iterator[str]:
    key = validate_key(key) if save_key or key else ""
    for change in plan_config(agent, base_url, model):
        if change.original == change.updated:
            yield f"配置已是最新：{change.path}"
            continue
        saved = change.write()
        yield f"已写入 {change.path}"
        if saved is not None:
            yield f"备份：{saved}"
    if save_key:
        result = persist_api_key(key, env_var=agent.envVar)
        for saved in result.backups:
            yield f"备份：{saved}"
        yield result.instructions
    else:
        yield env_instructions(env_var=agent.envVar)
    yield RELOAD_HINT


@dataclass(frozen=True)
class Detection:
    cli_path: Optional[str]
    cli_version: Optional[str]
    vscode_cli_path: Optional[str]
    extension_installed: Optional[bool]
    messages: tuple[str, ...]


def _detect_command(command: str, env: Mapping[str, str]) -> Optional[str]:
    try:
        return shutil.which(command, path=env.get("PATH"))
    except (OSError, ValueError):
        return None


def detect(
    agent: Optional[Agent] = None,
    platform: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Detection:
    platform = sys.platform if platform is None else platform
    env = os.environ if env is None else env
    cli, extension_id = (agent.cli, agent.vscodeExtension) if agent else ("codex", "openai.chatgpt")
    install_hint = agent.installHint if agent else "npm i -g @openai/codex；在 VS Code 扩展市场搜索“Codex”。"
    messages = []
    cli_path = _detect_command(cli, env)
    cli_version = None
    if cli_path:
        try:
            version = _run([cli_path, "--version"])
            if version.returncode == 0:
                cli_version = version.stdout.strip() or None
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        messages.append(f"{cli}：{cli_version or '已找到，版本查询失败'}")
    else:
        messages.append(f"未找到 {cli} CLI。安装提示：{install_hint}")

    code_path = _detect_command("code", env)
    if code_path is None:
        fallback = None
        if platform == "darwin":
            fallback = Path("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code")
        elif platform == "win32" and env.get("LOCALAPPDATA"):
            fallback = Path(env["LOCALAPPDATA"]) / "Programs" / "Microsoft VS Code" / "bin" / "code.cmd"
        try:
            if fallback is not None and fallback.is_file():
                code_path = str(fallback)
        except (OSError, ValueError):
            pass
    installed = None
    if code_path:
        try:
            extensions = _run([code_path, "--list-extensions"])
            if extensions.returncode == 0:
                installed = extension_id.casefold() in {line.strip().casefold() for line in extensions.stdout.splitlines()}
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        if installed is True:
            messages.append(f"已安装 VS Code 扩展 {extension_id}。")
        elif installed is False:
            messages.append(f"未安装 VS Code 扩展 {extension_id}。安装提示：{install_hint}")
        else:
            messages.append("已找到 VS Code CLI，查询扩展列表失败。请在 VS Code 扩展面板查看。")
    else:
        messages.append(
            f"未找到 VS Code CLI。请安装 VS Code，将 code 加入 PATH，或在扩展面板检查 {extension_id}。"
            f"安装提示：{install_hint}"
        )
    return Detection(cli_path, cli_version, code_path, installed, tuple(messages))


@dataclass(frozen=True)
class ConnectivityResult:
    ok: bool
    status: Optional[int]
    code: str
    message: str
    request_id: Optional[str] = None


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Authorization is scoped to the selected gateway URL.
        return None


def _request(
    open_request: Callable, request: Request
) -> tuple[int, Optional[str], bytes]:
    try:
        response = open_request(request, timeout=60)
    except HTTPError as error:
        response = error
    with response:
        status = getattr(response, "status", None)
        if status is None:
            status = response.getcode()
        request_id = next(
            (value for name, value in (response.headers or {}).items() if name.lower() == "x-request-id"),
            None,
        )
        return status, request_id, response.read(1024 * 1024)


def _response_json(body: bytes) -> object:
    try:
        return json.loads(body)
    except (ValueError, UnicodeError, RecursionError):
        return None


def _http_failure(status: int, body: bytes, request_id: Optional[str], key: str) -> ConnectivityResult:
    parsed = _response_json(body)
    detail = ""
    code = f"http_{status}"
    if isinstance(parsed, dict):
        error = parsed.get("error", parsed)
        if isinstance(error, dict):
            if isinstance(error.get("message"), str):
                detail = error["message"]
            if isinstance(error.get("code"), str) and error["code"]:
                code = error["code"]
        elif isinstance(error, str):
            detail = error
        if not detail and isinstance(parsed.get("message"), str):
            detail = parsed["message"]
    elif isinstance(parsed, str):
        detail = parsed
    else:
        detail = body.decode("utf-8", errors="replace")
    guidance_status = status
    keywords = r"balance|quota|insufficient|余额|额度"
    if status in (403, 429) and re.search(keywords, body.decode("utf-8", errors="replace") + detail, re.I):
        guidance_status = 402
    elif 500 <= status <= 599:
        guidance_status = 500
    guidance = ERROR_GUIDE.get(guidance_status, f"网关返回 HTTP {status}。")
    detail = " ".join(detail.replace(key, mask_key(key)).split())[:200]
    return ConnectivityResult(
        False, status, code.replace(key, mask_key(key))[:200],
        f"{guidance}\n网关消息：{detail}" if detail else guidance,
        request_id,
    )


def test_connectivity(
    base_url: str,
    key: str,
    model: str,
    opener: Optional[Callable] = None,
) -> ConnectivityResult:
    try:
        url = normalize_base_url(base_url)
        key = validate_key(key)
        if not model.strip():
            raise ValueError("请选择或填写模型。")
    except ValueError as error:
        return ConnectivityResult(False, None, "invalid_input", str(error))

    if opener is None:
        open_request = build_opener(_NoRedirect()).open
    else:
        open_request = opener if callable(opener) else opener.open
    headers = {"Authorization": f"Bearer {key}"}
    request_id = None
    try:
        request = Request(f"{url}/models", headers=headers, method="GET")
        status, request_id, body = _request(open_request, request)
        if request_id is not None:
            request_id = request_id.replace(key, mask_key(key))
        if status != 200:
            return _http_failure(status, body, request_id, key)
        models = _response_json(body)
        listed = models.get("data") if isinstance(models, dict) else models
        if isinstance(listed, list):
            ids = {item["id"] for item in listed if isinstance(item, dict) and isinstance(item.get("id"), str)}
            if ids and model not in ids:
                return ConnectivityResult(False, 404, "model_not_listed", ERROR_GUIDE[404], request_id)
        payload = json.dumps({"model": model, "input": "ping", "max_output_tokens": 16}).encode("utf-8")
        request = Request(
            f"{url}/responses", data=payload, method="POST",
            headers={**headers, "Content-Type": "application/json"},
        )
        status, request_id, body = _request(open_request, request)
        if request_id is not None:
            request_id = request_id.replace(key, mask_key(key))
        if status == 200:
            return ConnectivityResult(True, status, "ok", "连通性测试成功。", request_id)
        return _http_failure(status, body, request_id, key)
    except TimeoutError:
        return ConnectivityResult(False, None, "timeout", ERROR_GUIDE["timeout"], request_id)
    except URLError as error:
        code = "timeout" if isinstance(error.reason, TimeoutError) else "network"
        return ConnectivityResult(False, None, code, ERROR_GUIDE[code], request_id)
    except (HTTPException, OSError, ValueError):
        return ConnectivityResult(False, None, "network", ERROR_GUIDE["network"], request_id)


def connectivity_text(result: ConnectivityResult) -> str:
    status = f"HTTP {result.status} · " if result.status is not None else ""
    request_id = f"\nx-request-id：{result.request_id}" if result.request_id else ""
    return f"{status}{result.code}\n{result.message}{request_id}"
