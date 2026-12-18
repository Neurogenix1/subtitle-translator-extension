#!/usr/bin/env python3
"""Quick feasibility check for YouTube Subtitle Translator.

1. Reads an OpenAI-compatible provider endpoint and key from backend/.env
   (TRANSLATE_BASE_URL / TRANSLATE_API_KEY, or legacy GAPGPT_*), lists the
   provider's models, picks a cheap/fast translation model and a speech-to-text
   model, and saves TRANSLATE_MODEL / STT_MODEL back into backend/.env.
2. Checks that caption cues can be fetched for a sample YouTube video URL.

Run from backend/:  uv run python scripts/feasibility.py
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
ENV_PATH = BACKEND_DIR / ".env"
DEFAULT_SAMPLE = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


# --------------------------------------------------------------------------- env


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def update_env(path: Path, updates: dict[str, str]) -> None:
    """Update KEY=value lines in .env, preserving comments and other lines."""
    lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    pending = dict(updates)
    out: list[str] = []
    for raw in lines:
        stripped = raw.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in pending:
                out.append(f"{key}={pending.pop(key)}")
                continue
        out.append(raw)
    for key, value in pending.items():
        out.append(f"{key}={value}")
    path.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")


# ------------------------------------------------------------------- provider API


def http_json(url: str, api_key: str, timeout: int = 60) -> dict:
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
    )
    # Provider is reachable directly; ignore any system VPN proxy.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        detail = body[:300]
        try:
            parsed = json.loads(body)
            detail = parsed.get("error", {}).get("message") or parsed.get("detail") or detail
        except Exception:
            pass
        if exc.code in (401, 403):
            raise RuntimeError("Provider rejected the API key (HTTP %s). Check TRANSLATE_API_KEY in backend/.env." % exc.code) from None
        raise RuntimeError(f"Provider request failed (HTTP {exc.code}): {detail}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Could not reach provider: {exc.reason}") from None


def list_models(base_url: str, api_key: str) -> list[str]:
    payload = http_json(base_url.rstrip("/") + "/models", api_key)
    items = payload.get("data", payload if isinstance(payload, list) else [])
    ids: list[str] = []
    for item in items:
        if isinstance(item, str):
            ids.append(item)
        elif isinstance(item, dict) and item.get("id"):
            ids.append(str(item["id"]))
    return sorted(dict.fromkeys(ids))


def _version_key(model_id: str) -> tuple[float, ...]:
    """Roughly compare model generations, ignoring snapshot years (2024...)."""
    nums = [float(n) for n in re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])", model_id) if float(n) < 100]
    return tuple(nums)


def pick_translate_model(models: list[str]) -> str | None:
    """Pick a cheap, fast, multilingual chat model for natural Persian translation."""
    bad = (
        "embed", "whisper", "tts", "transcrib", "speech", "audio", "realtime", "image",
        "dall", "sora", "video", "moderation", "rerank", "guard", "codex", "computer-use",
        "deep-research", "search", "voice", "music", "diarize", "aqa", "learnlm", "robotics",
        "medical", "med-", "ocr", "translation-only",
    )
    families = [
        ("gpt-5", 5), ("gpt-4.1", 5), ("gpt-4o", 5), ("gemini", 5), ("qwen", 4),
        ("claude", 3), ("deepseek", 3), ("glm", 3), ("grok", 2), ("mistral", 2), ("llama", 1),
    ]
    sizes = [
        ("nano", 5), ("flash-lite", 5), ("mini", 4), ("lite", 4), ("flash", 4),
        ("haiku", 4), ("turbo", 3), ("fast", 3), ("instant", 3), ("air", 2), ("small", 2),
    ]
    penalties = [
        ("pro", -4), ("max", -4), ("ultra", -5), ("opus", -6), ("sonnet", -1),
        ("thinking", -6), ("reason", -5), ("preview", -1), ("exp", -2), ("deprecated", -9),
        ("legacy", -4), ("distill", -2), ("uncensored", -3), ("abliterated", -4),
    ]
    best: tuple[tuple, str] | None = None
    for model in models:
        mid = model.lower().split("/")[-1]
        if any(token in mid for token in bad):
            continue
        score = 0.0
        for key, pts in families:
            if key in mid:
                score += pts
                break
        for key, pts in sizes:
            if key in mid:
                score += pts
                break
        for key, pts in penalties:
            if key in mid:
                score += pts
        # Small open models are cheap but weaker for Persian; keep them behind hosted minis/flashes.
        if not any(k in mid for k in ("gpt", "gemini", "claude", "qwen", "deepseek", "glm", "grok")):
            score -= 1
        if any(y in mid for y in ("2024", "2025", "2026")):
            score -= 0.1  # prefer unversioned aliases when equal
        key = (score, _version_key(mid), -len(model))
        if best is None or key > best[0]:
            best = (key, model)
    return best[1] if best else None


def pick_stt_model(models: list[str]) -> str | None:
    """Pick a fast, inexpensive speech-to-text model with timestamps."""
    best: tuple[tuple, str] | None = None
    for model in models:
        mid = model.lower()
        base = mid.split("/")[-1]
        if not any(k in base for k in ("whisper", "transcribe", "stt", "speech-to-text")):
            continue
        score = 50.0
        if "realtime" in base:
            score -= 80
        if "tts" in base or "diarize" in base:
            score -= 100
        if "whisper" in base:
            if "turbo" in base or "large-v3-turbo" in base or "large-v3_turbo" in base:
                score = 100
            elif "large-v3" in base:
                score = 95
            elif base.endswith("whisper-1") or "whisper-1" in base:
                score = 90
            elif "large" in base:
                score = 80
            elif "medium" in base:
                score = 65
            elif "small" in base:
                score = 55
            elif "base" in base:
                score = 45
            elif "tiny" in base:
                score = 35
            if "distil" in base or "english-only" in base or base.endswith("-en"):
                score -= 40
        elif "transcribe" in base:
            if "mini" in base:
                score = 92
            else:
                score = 84
        key = (score, -len(model))
        if best is None or key > best[0]:
            best = (key, model)
    return best[1] if best else None


# ------------------------------------------------------------------ YouTube via HTTP


def system_proxy() -> str | None:
    """Proxy for YouTube access: YTDLP_PROXY/HTTPS_PROXY/HTTP_PROXY, else Windows system proxy."""
    for name in ("YTDLP_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(name)
        if value:
            return value
    if os.name == "nt":
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") as key:
                enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
                server, _ = winreg.QueryValueEx(key, "ProxyServer")
            if enabled and server:
                server = str(server)
                if "=" in server:  # e.g. "http=host:port;https=host:port"
                    parts = dict(p.split("=", 1) for p in server.split(";") if "=" in p)
                    server = parts.get("https") or parts.get("http") or ""
                if server:
                    return server if "://" in server else "http://" + server
        except OSError:
            pass
    proxies = urllib.request.getproxies()
    return proxies.get("https") or proxies.get("http")


def youtube_opener(proxy: str | None) -> urllib.request.OpenerDirector:
    handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy} if proxy else {})
    return urllib.request.build_opener(handler)


def parse_timedtext(xml: str) -> list[dict]:
    cues: list[dict] = []
    root = ET.fromstring(xml)
    for node in root.iter():
        tag = node.tag.split("}")[-1]
        if tag == "text":
            start, dur = float(node.get("start", 0)), float(node.get("dur", 2))
            text = " ".join("".join(node.itertext()).split())
        elif tag == "p":  # srv3: t/d in milliseconds
            start, dur = float(node.get("t", 0)) / 1000, float(node.get("d", 2000)) / 1000
            text = " ".join("".join(node.itertext()).split())
        else:
            continue
        if text:
            cues.append({"id": len(cues) + 1, "start": round(start, 3), "end": round(start + dur, 3), "text": text})
    return cues


def parse_json3(raw: str) -> list[dict]:
    cues: list[dict] = []
    data = json.loads(raw)
    for event in data.get("events", []):
        segs = event.get("segs") or []
        text = " ".join("".join(s.get("utf8", "") for s in segs).split())
        if not text or text.startswith("["):
            continue
        start = event.get("tStartMs", 0) / 1000
        end = start + event.get("dDurationMs", 2000) / 1000
        cues.append({"id": len(cues) + 1, "start": round(start, 3), "end": round(end, 3), "text": text})
    return cues


def parse_vtt(raw: str) -> list[dict]:
    cues: list[dict] = []
    blocks = re.split(r"\n\s*\n", raw.replace("\r\n", "\n"))
    ts = re.compile(r"(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})")
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        for i, line in enumerate(lines):
            m = ts.search(line)
            if not m:
                continue
            g = [int(x) if x else 0 for x in m.groups()]
            start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
            end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
            text = " ".join(re.sub(r"<[^>]+>", "", " ".join(lines[i + 1:])).split())
            if text:
                cues.append({"id": len(cues) + 1, "start": round(start, 3), "end": round(end, 3), "text": text})
            break
    return cues


def fetch_page_caption_info(video_url: str, proxy: str | None) -> tuple[dict, list[dict]]:
    req = urllib.request.Request(video_url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
    html = youtube_opener(proxy).open(req, timeout=30).read().decode("utf-8", "replace")
    matches = re.findall(r"ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;\s*(?:var|</script>)", html)
    if not matches:
        return {}, []
    data = json.loads(matches[0])
    tracks = data.get("captions", {}).get("playerCaptionsTracklistRenderer", {}).get("captionTracks", [])
    return data, tracks


def try_direct_timedtext(tracks: list[dict], proxy: str | None) -> list[dict]:
    if not tracks:
        return []
    manual = [t for t in tracks if not t.get("kind")]
    track = (manual or tracks)[0]
    opener = youtube_opener(proxy)
    for suffix in ("&fmt=json3", ""):
        try:
            req = urllib.request.Request(track["baseUrl"] + suffix, headers={"User-Agent": UA})
            raw = opener.open(req, timeout=30).read().decode("utf-8", "replace")
            if not raw.strip():
                continue
            cues = parse_json3(raw) if raw.lstrip().startswith("{") else parse_timedtext(raw)
            if cues:
                return cues
        except Exception:
            continue
    return []


def fetch_with_ytdlp(video_url: str, proxy: str | None) -> list[dict]:
    """Reliable fallback: yt-dlp handles YouTube's current caption endpoints/PO tokens."""
    import yt_dlp  # installed as a backend dependency by uv

    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noprogress": True}
    if proxy:
        opts["proxy"] = proxy
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(video_url, download=False)

    def track_list(store: dict | None) -> list[tuple[str, list[dict]]]:
        out = []
        for lang, formats in (store or {}).items():
            if isinstance(formats, list) and formats:
                out.append((lang, formats))
        return out

    manual = track_list(info.get("subtitles"))
    auto = track_list(info.get("automatic_captions"))

    def pick(tracks: list[tuple[str, list[dict]]]) -> tuple[str, dict] | None:
        if not tracks:
            return None
        # Prefer the original language, not an auto-translated variant like "fa-en".
        original = [t for t in tracks if "-" not in t[0] or t[0].split("-")[0] in ("zh", "pt")]
        lang, formats = (original or tracks)[0]
        by_ext = {str(f.get("ext")): f for f in formats}
        for ext in ("json3", "srv1", "srv3", "vtt"):
            if ext in by_ext and by_ext[ext].get("url"):
                return ext, by_ext[ext]
        return None

    chosen = pick(manual) or pick(auto)
    if not chosen:
        return []
    ext, fmt = chosen
    req = urllib.request.Request(fmt["url"], headers={"User-Agent": UA})
    raw = youtube_opener(proxy).open(req, timeout=30).read().decode("utf-8", "replace")
    if ext == "json3":
        return parse_json3(raw)
    if ext == "vtt":
        return parse_vtt(raw)
    return parse_timedtext(raw)


def check_captions(video_url: str) -> bool:
    proxy = system_proxy()
    print(f"\n== Caption check ==\nSample: {video_url}")
    print(f"YouTube proxy: {proxy or 'direct'}")
    tracks: list[dict] = []
    try:
        data, tracks = fetch_page_caption_info(video_url, proxy)
        title = data.get("videoDetails", {}).get("title")
        if title:
            print(f"Title: {title}")
        if tracks:
            names = [f"{t.get('languageCode')}{' (auto)' if t.get('kind') == 'asr' else ''}" for t in tracks[:12]]
            print(f"Found {len(tracks)} caption track(s) in player response: {', '.join(names)}")
        else:
            print("No caption tracks found in the page's player response.")
    except Exception as exc:
        print(f"Page check warning: {type(exc).__name__}: {exc}")

    cues: list[dict] = []
    source = ""
    try:
        cues = try_direct_timedtext(tracks, proxy)
        if cues:
            source = "direct timedtext"
    except Exception as exc:
        print(f"Direct timedtext warning: {type(exc).__name__}: {exc}")
    if not cues and tracks:
        print("Direct timedtext was empty (YouTube sometimes requires a browser PO token); trying yt-dlp...")
        try:
            cues = fetch_with_ytdlp(video_url, proxy)
            if cues:
                source = "yt-dlp"
        except ImportError:
            print("yt-dlp is not installed yet — run `uv sync` first.")
        except Exception as exc:
            print(f"yt-dlp caption fetch failed: {type(exc).__name__}: {exc}")
    if not cues:
        print("FAILED: could not fetch caption cues.")
        return False
    print(f"Fetched {len(cues)} caption cue(s) via {source}. First 3:")
    for cue in cues[:3]:
        text = cue["text"] if len(cue["text"]) <= 90 else cue["text"][:87] + "..."
        print(f"  [{cue['start']:.2f}s - {cue['end']:.2f}s] {text}")
    return True


# ------------------------------------------------------------------------- main


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    env = read_env(ENV_PATH)
    api_key = (env.get("TRANSLATE_API_KEY") or env.get("GAPGPT_API_KEY") or "").strip()
    base_url = (env.get("TRANSLATE_BASE_URL") or env.get("GAPGPT_BASE_URL") or "").strip().rstrip("/")
    sample = env.get("SAMPLE_VIDEO_URL") or os.environ.get("SAMPLE_VIDEO_URL") or DEFAULT_SAMPLE

    provider_ok = False
    print("== Model discovery ==")
    if not api_key:
        print("SKIPPED: TRANSLATE_API_KEY is empty in backend/.env. Add your key there and re-run.")
    elif not base_url:
        print("SKIPPED: TRANSLATE_BASE_URL is empty in backend/.env. Set your provider's base URL and re-run.")
    else:
        print(f"GET {base_url}/models (key loaded from backend/.env: {len(api_key)} chars)")
        try:
            models = list_models(base_url, api_key)
            print(f"Models ({len(models)}):")
            for model in models:
                print(f"  - {model}")
            translate_model = pick_translate_model(models)
            stt_model = pick_stt_model(models)
            updates: dict[str, str] = {}
            if translate_model:
                updates["TRANSLATE_MODEL"] = translate_model
                print(f"\nTRANSLATE_MODEL={translate_model}  (cheap/fast chat model)")
            else:
                print("\nWARNING: no suitable chat model found in the model list.")
            if stt_model:
                updates["STT_MODEL"] = stt_model
                print(f"STT_MODEL={stt_model}  (speech-to-text)")
            else:
                print("WARNING: no speech-to-text model found in the model list.")
            if updates:
                update_env(ENV_PATH, updates)
                print("Saved model IDs to backend/.env")
            provider_ok = bool(translate_model and stt_model)
        except RuntimeError as exc:
            print(f"FAILED: {exc}")

    captions_ok = check_captions(sample)
    print("\n== Result ==")
    print(f"Provider/models: {'OK' if provider_ok else 'NOT OK'}")
    print(f"Caption cues:    {'OK' if captions_ok else 'NOT OK'}")
    return 0 if (provider_ok and captions_ok) else 1


if __name__ == "__main__":
    sys.exit(main())
