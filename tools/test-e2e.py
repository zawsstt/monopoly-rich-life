#!/usr/bin/env python3
"""
Tier 3 & Tier 4 — 自动化无头 Chromium 端到端、3D 渲染/GPU 泄漏、移动端横屏与双端联机测试
用法：
  python3 tools/test-e2e.py                      # 运行全部套件（desktop + mobile + mp）
  python3 tools/test-e2e.py --only=desktop       # 仅桌面 Classic + Modern + GPU 泄漏检查
  python3 tools/test-e2e.py --only=mobile        # 仅移动端横屏（844x390 / 667x375）+ 竖屏门禁
  python3 tools/test-e2e.py --only=mp            # 仅双端联机 E2E（依托 tools/mock-supabase.mjs）
"""
import argparse
import http.server
import json
import os
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(REPO_ROOT), **kwargs)

    def log_message(self, fmt, *args):
        pass


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_mock_supabase() -> tuple[subprocess.Popen, int]:
    port = find_free_port()
    env = os.environ.copy()
    env["MOCK_SUPABASE_PORT"] = str(port)
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "tools" / "mock-supabase.mjs"), str(port)],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 8.0
    while time.time() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=1)
            raise RuntimeError(f"mock-supabase exited prematurely ({proc.returncode}): {out} {err}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/__health", timeout=0.5) as resp:
                if resp.status == 200:
                    return proc, port
        except Exception:
            time.sleep(0.1)
    proc.terminate()
    raise RuntimeError("mock-supabase did not become healthy in time")


class FailureRecorder:
    def __init__(self):
        self.results: list[tuple[str, bool, str]] = []

    def run(self, name: str, fn):
        t0 = time.time()
        try:
            detail = fn() or "ok"
            dt = time.time() - t0
            print(f"  [PASS] {name} ({dt:.2f}s) — {detail}", flush=True)
            self.results.append((name, True, detail))
        except Exception as e:
            dt = time.time() - t0
            print(f"  [FAIL] {name} ({dt:.2f}s) — {e}", flush=True)
            self.results.append((name, False, str(e)))


def attach_monitors(page, local_base: str):
    state = {"console_errs": [], "page_errs": [], "http_fails": []}
    page.on(
        "console",
        lambda m: state["console_errs"].append(m.text) if m.type == "error" else None,
    )
    page.on("pageerror", lambda e: state["page_errs"].append(str(e)))
    page.on(
        "response",
        lambda r: state["http_fails"].append(f"{r.status} {r.url}")
        if r.status >= 400 and r.url.startswith(local_base)
        else None,
    )
    return state


def assert_clean_monitors(page, mon: dict, label: str):
    win_errs = page.evaluate("() => window.__errs || []")
    issues = []
    if mon["console_errs"]:
        issues.append(f"console.error={mon['console_errs'][:5]}")
    if mon["page_errs"]:
        issues.append(f"pageerror={mon['page_errs'][:5]}")
    if mon["http_fails"]:
        issues.append(f"http>=400={mon['http_fails'][:5]}")
    if win_errs:
        issues.append(f"window.__errs={win_errs[:5]}")
    if issues:
        raise AssertionError(f"{label} runtime errors: " + " | ".join(issues))


def scan_nan_geometries(page, groups: list[str]) -> list[dict]:
    return page.evaluate(
        """(groups) => {
            const hits = [];
            function scanGroup(tag, g) {
                if (!g || typeof g.traverse !== 'function') return;
                g.traverse(o => {
                    if (o.isMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.position) {
                        const arr = o.geometry.attributes.position.array;
                        for (let i = 0; i < arr.length; i++) {
                            if (Number.isNaN(arr[i])) {
                                hits.push({ tag, mesh: o.name || o.geometry.type, idx: i });
                                break;
                            }
                        }
                        if (!o.geometry.userData || !o.geometry.userData.shared) {
                            try { o.geometry.dispose(); } catch (e) {}
                        }
                    }
                });
            }
            for (const gname of groups) {
                const reg = window[gname];
                if (!reg) continue;
                for (const [k, fn] of Object.entries(reg)) {
                    if (typeof fn !== 'function') continue;
                    if (gname.startsWith('Props3D')) {
                        for (let lv = 1; lv <= 4; lv++) {
                            try { scanGroup(`${gname}[${k}]@lv${lv}`, fn(lv)); }
                            catch (e) { hits.push({ tag: `${gname}[${k}]@lv${lv}`, err: e.message }); }
                        }
                    } else {
                        try { scanGroup(`${gname}[${k}]`, fn()); }
                        catch (e) { hits.push({ tag: `${gname}[${k}]`, err: e.message }); }
                    }
                }
            }
            return hits;
        }""",
        groups,
    )


def wait_boot_ready(page, timeout_ms: int):
    page.wait_for_function("() => window.__initStage === 'done'", timeout=timeout_ms)
    page.wait_for_function(
        "() => { const b = document.getElementById('boot'); return !b || b.classList.contains('off'); }",
        timeout=timeout_ms,
    )


def wait_game_ready(page, timeout_ms: int):
    page.wait_for_function(
        """() => document.body.classList.contains('v3d-on') &&
                 (!document.getElementById('board-boot') ||
                  getComputedStyle(document.getElementById('board-boot')).display === 'none')""",
        timeout=timeout_ms,
    )


def test_desktop_classic(browser, base_url: str, timeout_ms: int) -> str:
    ctx = browser.new_context(viewport={"width": 1280, "height": 720})
    page = ctx.new_page()
    mon = attach_monitors(page, base_url)
    page.route("https://*.supabase.co/**", lambda r: r.abort())
    step = "init"
    try:
        step = "goto"
        page.goto(f"{base_url}/index.html?theme=classic&nofly=1", wait_until="domcontentloaded", timeout=timeout_ms)
        step = "wait_boot"
        wait_boot_ready(page, timeout_ms)

        # 1. Verify window exports & 0 NaN geometries in classic models
        step = "exports_and_nan"
        exports = page.evaluate(
            """() => ({
                V3D: typeof window.V3D,
                SUPA_RTC: typeof window.SUPA_RTC,
                PSA: typeof window.PSA,
                NET: typeof window.NET,
                BuildAnim3D: typeof window.BuildAnim3D,
            })"""
        )
        for k in ("V3D", "SUPA_RTC", "PSA", "NET"):
            if exports[k] != "object":
                raise AssertionError(f"Expected window.{k} === 'object', got {exports[k]!r}")

        nans = scan_nan_geometries(page, ["Special3D", "Props3D", "Char3D"])
        if nans:
            raise AssertionError(f"Classic theme NaN geometries: {nans[:5]}")

        # 2. Start match
        boot_ms = page.evaluate("() => window.__bootMs || null")
        step = "start_match"
        page.click("#btn-start")
        wait_game_ready(page, timeout_ms)
        time.sleep(1.0)

        # 3. Rules modal open & Escape close (run before rolling so no random buy modal collides)
        step = "rules_modal_escape"
        page.click("#btn-rules")
        page.wait_for_selector("#modal-root .modal", timeout=15000)
        page.keyboard.press("Escape")
        page.wait_for_function("() => ui.modalOpenCount === 0 && document.querySelectorAll('#modal-root .modal').length === 0", timeout=15000)

        # 4. Verify V3D.playBuildAnim & deed replay button (clean board before dice turn changes state)
        step = "build_anim_and_replay"
        anim_check = page.evaluate(
            """() => {
                G.tiles[1].owner = 0;
                G.tiles[1].level = 2;
                ui.updateTile(1);
                const played = window.V3D.playBuildAnim(1, 2);
                const tileEl = document.querySelector('.tile[data-idx="1"]');
                if (tileEl) tileEl.click();
                const replayBtn = document.querySelector('#modal-root #deed-replay');
                const hasReplay = !!replayBtn;
                if (replayBtn) replayBtn.click();
                else {
                    const closeBtn = document.querySelector('#modal-root #deed-close');
                    if (closeBtn) closeBtn.click();
                }
                return { played: !!played, hasReplay };
            }"""
        )
        if not anim_check["played"]:
            raise AssertionError("window.V3D.playBuildAnim(1, 2) returned falsy")
        if not anim_check["hasReplay"]:
            raise AssertionError("Deed modal missing #deed-replay button for owned Lv2 property")
        page.wait_for_function("() => ui.modalOpenCount === 0 && document.querySelectorAll('#modal-root .modal').length === 0", timeout=15000)

        # 5. Roll dice & verify turn advances cleanly (#btn-roll.show has continuous CSS pulse animation)
        step = "roll_dice"
        page.evaluate("() => { G.speed = 3; }")
        before_roll = page.evaluate("() => ({ pos: G.players[0].pos, cur: G.cur, round: G.round })")
        page.wait_for_function("() => { const b = document.getElementById('btn-roll'); return b && b.classList.contains('show') && !b.disabled; }", timeout=timeout_ms)
        page.locator("#btn-roll").click(force=True)
        page.wait_for_function(
            "(prev) => G.players[0].pos !== prev.pos || G.cur !== prev.cur || G.round !== prev.round || document.querySelectorAll('#modal-root .modal').length > 0",
            arg=before_roll,
            timeout=timeout_ms,
        )

        # 6. GPU memory leak check across 2 restarts (same 4-char roster so glbCharCache is steady-state)
        step = "gpu_restart_leak"
        mem1 = page.evaluate("() => ({ ...window.V3D.renderer.info.memory, calls: window.V3D.renderer.info.render.calls })")
        page.evaluate("() => newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000, maxRounds: 0 })")
        wait_game_ready(page, timeout_ms)
        time.sleep(1.5)
        mem2 = page.evaluate("() => ({ ...window.V3D.renderer.info.memory, calls: window.V3D.renderer.info.render.calls })")

        page.evaluate("() => newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000, maxRounds: 0 })")
        wait_game_ready(page, timeout_ms)
        time.sleep(1.5)
        mem3 = page.evaluate("() => ({ ...window.V3D.renderer.info.memory, calls: window.V3D.renderer.info.render.calls })")

        geo_growth = mem3["geometries"] - mem2["geometries"]
        tex_growth = mem3["textures"] - mem2["textures"]
        if geo_growth > 10 or tex_growth > 5:
            raise AssertionError(
                f"GPU leak across restarts: mem2={mem2} -> mem3={mem3} (dGeo={geo_growth}, dTex={tex_growth})"
            )

        # 7. Back to menu
        step = "back_to_menu"
        page.evaluate("() => main.backToMenu()")
        page.wait_for_function(
            "() => !document.getElementById('start-screen').classList.contains('hidden')",
            timeout=5000,
        )

        assert_clean_monitors(page, mon, "Desktop Classic")
        return f"boot={boot_ms}ms calls={mem3['calls']} geo={mem1['geometries']}->{mem2['geometries']}->{mem3['geometries']} tex={mem1['textures']}->{mem2['textures']}->{mem3['textures']}"
    except Exception as e:
        raise AssertionError(f"[step={step}] {e}") from e
    finally:
        ctx.close()


def test_desktop_modern(browser, base_url: str, timeout_ms: int) -> str:
    ctx = browser.new_context(viewport={"width": 1280, "height": 720})
    page = ctx.new_page()
    mon = attach_monitors(page, base_url)
    page.route("https://*.supabase.co/**", lambda r: r.abort())
    try:
        page.goto(f"{base_url}/index.html?theme=modern&nofly=1", wait_until="domcontentloaded", timeout=timeout_ms)
        wait_boot_ready(page, timeout_ms)

        nans = scan_nan_geometries(page, ["Special3DModern", "Props3DModern"])
        if nans:
            raise AssertionError(f"Modern theme NaN geometries: {nans[:5]}")

        page.click("#btn-start")
        wait_game_ready(page, timeout_ms)
        time.sleep(0.5)

        calls = page.evaluate("() => window.V3D && window.V3D.renderer ? window.V3D.renderer.info.render.calls : -1")
        assert_clean_monitors(page, mon, "Desktop Modern")
        return f"0 NaN geometries, render.calls={calls}"
    finally:
        ctx.close()


def test_mobile_viewports(browser, base_url: str, timeout_ms: int) -> str:
    # 1. Portrait 390x844 -> rotate gate MUST be visible
    ctx_p = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    page_p = ctx_p.new_page()
    mon_p = attach_monitors(page_p, base_url)
    page_p.route("https://*.supabase.co/**", lambda r: r.abort())
    try:
        page_p.goto(f"{base_url}/index.html?theme=classic&nofly=1", wait_until="domcontentloaded", timeout=timeout_ms)
        wait_boot_ready(page_p, timeout_ms)
        gate_vis = page_p.evaluate("() => getComputedStyle(document.getElementById('rotate-gate')).display !== 'none'")
        if not gate_vis:
            raise AssertionError("Mobile portrait 390x844 did not show #rotate-gate")
        assert_clean_monitors(page_p, mon_p, "Mobile Portrait 390x844")
    finally:
        ctx_p.close()

    # 2. Landscape 844x390 and 667x375
    notes = []
    for w, h in ((844, 390), (667, 375)):
        ctx = browser.new_context(viewport={"width": w, "height": h}, has_touch=True, is_mobile=True)
        page = ctx.new_page()
        mon = attach_monitors(page, base_url)
        page.route("https://*.supabase.co/**", lambda r: r.abort())
        try:
            page.goto(f"{base_url}/index.html?theme=classic&nofly=1", wait_until="domcontentloaded", timeout=timeout_ms)
            wait_boot_ready(page, timeout_ms)

            start_check = page.evaluate(
                """() => ({
                    gateVis: getComputedStyle(document.getElementById('rotate-gate')).display !== 'none',
                    scrollW: document.documentElement.scrollWidth,
                    clientW: document.documentElement.clientWidth,
                })"""
            )
            if start_check["gateVis"]:
                raise AssertionError(f"Landscape {w}x{h} unexpectedly showed #rotate-gate")
            if start_check["scrollW"] > start_check["clientW"] + 2:
                raise AssertionError(f"Start screen horizontal overflow at {w}x{h}: {start_check}")

            page.click("#btn-start")
            wait_game_ready(page, timeout_ms)
            time.sleep(0.3)

            # Open Rules modal (handling both direct button and compact mobile topbar menu) and verify modal scale & safe-area
            if page.locator("#btn-rules").is_visible():
                page.click("#btn-rules")
            else:
                page.evaluate("() => { const b = document.getElementById('btn-rules'); if (b) b.click(); }")
            page.wait_for_selector("#modal-root .modal", timeout=5000)
            time.sleep(0.15)
            layout = page.evaluate(
                """() => {
                    const root = document.documentElement;
                    const body = document.body;
                    const rs = getComputedStyle(root);
                    const modalScale = parseFloat(rs.getPropertyValue('--modal-scale') || '1');
                    const m = document.querySelector('#modal-root .modal');
                    const mr = m ? m.getBoundingClientRect() : null;

                    // Test safe-area inset preservation on #main (--sa-* is declared on body in style.css)
                    body.style.setProperty('--sa-l', '44px');
                    body.style.setProperty('--sa-r', '44px');
                    const mainEl = document.getElementById('main');
                    const padL = mainEl ? parseFloat(getComputedStyle(mainEl).paddingLeft) : 0;
                    body.style.removeProperty('--sa-l');
                    body.style.removeProperty('--sa-r');

                    return {
                        modalScale,
                        modalW: mr ? Math.round(mr.width) : 0,
                        modalH: mr ? Math.round(mr.height) : 0,
                        padL,
                        scrollW: root.scrollWidth,
                        clientW: root.clientWidth,
                    };
                }"""
            )
            if layout["scrollW"] > layout["clientW"] + 2:
                raise AssertionError(f"Game screen horizontal overflow at {w}x{h}: {layout}")
            if layout["modalScale"] < 0.84:
                raise AssertionError(f"Regular modal shrunk below 0.85 at {w}x{h}: --modal-scale={layout['modalScale']}")
            if layout["padL"] < 40:
                raise AssertionError(f"Safe-area --sa-l clobbered on #main at {w}x{h}: paddingLeft={layout['padL']}px")

            page.keyboard.press("Escape")
            assert_clean_monitors(page, mon, f"Mobile Landscape {w}x{h}")
            notes.append(f"{w}x{h}:scale={layout['modalScale']:.2f},saL={layout['padL']:.0f}px")
        finally:
            ctx.close()

    return "portrait-gate OK; " + ", ".join(notes)


def test_multiplayer_e2e(browser, base_url: str, timeout_ms: int) -> str:
    proc, mp_port = start_mock_supabase()
    sb_url = f"http://127.0.0.1:{mp_port}"
    ctx_host = browser.new_context(viewport={"width": 1280, "height": 720})
    ctx_guest = browser.new_context(viewport={"width": 1280, "height": 720})
    host = ctx_host.new_page()
    guest = ctx_guest.new_page()
    mon_h = attach_monitors(host, base_url)
    mon_g = attach_monitors(guest, base_url)
    step = "init"
    try:
        # 1. Host boots & creates room (quality=low avoids dual-context SwiftShader CPU contention while still exercising full V3D)
        step = "host_create_room"
        host.goto(f"{base_url}/index.html?sb={sb_url}&nofly=1&quality=low", wait_until="domcontentloaded", timeout=timeout_ms)
        wait_boot_ready(host, timeout_ms)
        host.fill("#opt-name", "房主一号")
        host.click("#btn-net")
        host.click("#net-create")
        host.wait_for_function(
            "() => /^[A-Z0-9]{5}$/.test((document.getElementById('net-code')?.textContent || '').trim())",
            timeout=timeout_ms,
        )
        code = host.eval_on_selector("#net-code", "el => el.textContent.trim()")

        # 2. Guest boots with ?join=CODE and joins
        step = "guest_join_room"
        guest.goto(f"{base_url}/index.html?sb={sb_url}&join={code}&nofly=1&quality=low", wait_until="domcontentloaded", timeout=timeout_ms)
        wait_boot_ready(guest, timeout_ms)
        guest.wait_for_function(
            "(c) => (document.getElementById('net-join-code')?.value || '').trim().toUpperCase() === c",
            arg=code,
            timeout=8000,
        )
        guest.fill("#net-join-name", "客人二号")
        guest.click("#net-join-btn")

        # Wait until host sees guest in #net-guests & verify exact single-seat registration (no duplicate hello!)
        step = "host_see_guest"
        host.wait_for_function(
            "() => (document.getElementById('net-guests')?.textContent || '').includes('客人二号')",
            timeout=timeout_ms,
        )
        time.sleep(0.6)
        guest_info = host.evaluate("() => NET.guestInfo()")
        if len(guest_info) != 1 or guest_info[0].get("seat") != 1:
            raise AssertionError(f"Expected exactly 1 guest at seat 1 (duplicate-hello regression), got {guest_info}")

        # 3. Host launches match -> both reach v3d-on with synced game state
        step = "launch_and_sync"
        host.click("#net-launch")
        wait_game_ready(host, max(timeout_ms, 60000))
        wait_game_ready(guest, max(timeout_ms, 60000))

        sync_state = guest.evaluate(
            """() => ({
                players: G.players.length,
                round: G.round,
                hostName: G.players[0]?.name || '',
                guestName: G.players[1]?.name || '',
                localIdx: G.localIdx,
                mySeat: NET.mySeat,
            })"""
        )
        if sync_state["players"] != 4 or sync_state["round"] != 1 or sync_state["mySeat"] != 1:
            raise AssertionError(f"Guest state not synced after start: {sync_state}")

        # 4. Guest types chat message containing SPACES (verifies Space key is NOT hijacked!)
        step = "guest_chat_spaces"
        guest.wait_for_selector("#chat-input", state="visible", timeout=10000)
        guest.click("#chat-input")
        msg = "hello world space test"
        guest.keyboard.type(msg)
        typed_val = guest.eval_on_selector("#chat-input", "el => el.value")
        if typed_val != msg:
            raise AssertionError(f"Guest Spacebar hijacked in #chat-input: expected {msg!r}, got {typed_val!r}")
        guest.click("#chat-send")

        step = "host_receive_chat"
        host.wait_for_function(
            "(m) => (document.getElementById('chat-feed')?.textContent || '').includes(m)",
            arg=msg,
            timeout=15000,
        )

        assert_clean_monitors(host, mon_h, "MP Host")
        assert_clean_monitors(guest, mon_g, "MP Guest")
        return f"room={code}, seats=1, host={sync_state['hostName']}, guest={sync_state['guestName']}, chat-with-spaces synced OK"
    except Exception as e:
        raise AssertionError(f"[step={step}] {e}") from e
    finally:
        ctx_host.close()
        ctx_guest.close()
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()


def main():
    parser = argparse.ArgumentParser(description="Monopoly Rich Life E2E verification suite")
    parser.add_argument("--only", choices=["desktop", "mobile", "mp"], default=None)
    parser.add_argument("--timeout", type=int, default=30)
    args = parser.parse_args()
    timeout_ms = args.timeout * 1000

    httpd = ThreadedHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{port}"
    print(f"[test-e2e] Serving {REPO_ROOT} on {base_url}")

    rec = FailureRecorder()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--use-gl=angle",
                    "--use-angle=swiftshader",
                    "--enable-webgl",
                    "--ignore-gpu-blocklist",
                ],
            )
            try:
                if args.only in (None, "desktop"):
                    rec.run("Tier 3A — Desktop Classic (1280x720, BuildAnim, GPU Leak)", lambda: test_desktop_classic(browser, base_url, timeout_ms))
                    rec.run("Tier 3B — Desktop Modern (1280x720, 0 NaN Geometries)", lambda: test_desktop_modern(browser, base_url, timeout_ms))
                if args.only in (None, "mobile"):
                    rec.run("Tier 3C — Mobile Portrait Gate & Landscape (844x390 / 667x375)", lambda: test_mobile_viewports(browser, base_url, timeout_ms))
                if args.only in (None, "mp"):
                    rec.run("Tier 4 — Dual-Context Multiplayer E2E (mock-supabase)", lambda: test_multiplayer_e2e(browser, base_url, timeout_ms))
            finally:
                browser.close()
    finally:
        httpd.shutdown()

    passed = sum(1 for _, ok, _ in rec.results if ok)
    failed = sum(1 for _, ok, _ in rec.results if not ok)
    print(f"\n[test-e2e] Summary: {passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
