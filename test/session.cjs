// 先编译框架，再运行 node --test test/session.cjs
const assert = require("node:assert/strict");
const test = require("node:test");
const { BackendServer } = require("../lib/components/backendServer");
const { FrontendServer } = require("../lib/components/frontendServer");
const { Session } = require("../lib/components/session");
const SessionRemote = require("../lib/sysRpc/frontend/sessionRemote").default;

function setup(t, sync = true) {
    // 在内存中连接前后端，保留实际转发帧和 Session 查询逻辑。
    t.mock.timers.enable({ apis: ["setInterval"] });
    const handled = [];
    const app = {
        base: __dirname,
        serverType: "game",
        someconfig: { session: { noNeedSyncServerTypes: sync ? [] : ["game"] } },
        routeConfig2: [["game", "main", "read"]],
        rpcPool: { getSocket: () => ({}) },
        sysRpc: () => ({ frontend: { sessionRemote: remote } }),
        filter: { beforeFilter: async () => true, afterFilter() {} },
        logger() {},
    };
    const backend = new BackendServer(app);
    backend.msgHandler.main = {
        read(msg, session) {
            handled.push([msg, session.sid, session.get("role")]);
        },
    };
    let current;
    let delivery;
    const remote = new SessionRemote({ getSession: () => current });
    const lookup = t.mock.method(remote, "getSession");
    const gateway = new FrontendServer({
        base: __dirname,
        serverType: "gate",
        frontend: true,
        someconfig: {},
        router: { game: () => "X" },
        getServerById: () => ({ serverType: "game" }),
        rpcPool: {
            getSocket: () => ({
                send(head, body) {
                    assert.equal(head.readUInt32BE(0), head.length + body.length - 4);
                    delivery = backend.handleMsg(current.sid, Buffer.concat([head.subarray(4), body]));
                },
            }),
        },
    });
    function login(role, sid = "A", sessionId, uid = 42) {
        current = new Session(sid, sessionId);
        current.uid = uid;
        current.set({ role });
        return current;
    }
    function send(msg) {
        gateway.clientManager.doRemote({ cmd: 0, msg: Buffer.from(JSON.stringify(msg)) }, current, app.routeConfig2[0]);
        return delivery;
    }
    function delayNextLookup() {
        let release;
        const pending = new Promise((resolve) => {
            release = resolve;
        });
        lookup.mock.mockImplementationOnce(() => pending);
        return release;
    }
    return { backend, login, send, lookup, delayNextLookup, handled, cached: () => backend.getSession(42) };
}

function fillCache(backend, first, last) {
    for (let uid = first; uid <= last; uid++) {
        const session = new Session("A", uid);
        session.uid = uid;
        backend.addSession(session);
    }
}

test("刷新和新增 Session 同批返回时，达到清理门槛也能处理两条消息", async (t) => {
    const { backend, login, send, handled } = setup(t);
    fillCache(backend, 1, 3199);
    login("refreshed", "A", 42);
    const refresh = send(1);
    login("new", "A", 3200, 3200);
    await Promise.all([refresh, send(2)]);
    assert.deepEqual(handled, [
        [1, "A", "refreshed"],
        [2, "A", "new"],
    ]);
    assert.equal(backend.sessionMap.size, 3200);
    t.mock.timers.tick(1000);
    assert.equal(backend.sessionMap.size, 2900);
});

test("每秒检查缓存容量，未达到门槛时不清理，突增后一次淘汰最早的一批", (t) => {
    const { backend } = setup(t);
    fillCache(backend, 1, 3199);
    t.mock.timers.tick(1000);
    assert.equal(backend.sessionMap.size, 3199);
    fillCache(backend, 3200, 5000);
    t.mock.timers.tick(999);
    assert.equal(backend.sessionMap.size, 5000);
    t.mock.timers.tick(1);
    assert.equal(backend.sessionMap.size, 2900);
    assert.equal(backend.getSession(2100), undefined);
    assert.ok(backend.getSession(2101));
});

test("同一连接复用查询，修改版本后刷新，同 UID 重登隔离本地数据", async (t) => {
    const { login, send, lookup, handled, cached } = setup(t);
    const first = login("R1");
    await Promise.all([send(1), send(2)]);
    await send(3);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(handled.length, 3);
    const old = cached();
    old.setLocal("local", 1);
    const second = login("R2");
    assert.equal(first.version, second.version);
    assert.notEqual(first.sessionId, second.sessionId);
    await send(4);
    assert.deepEqual(handled.at(-1), [4, "A", "R2"]);
    assert.equal(old.get("role"), "R1");
    assert.equal(cached().getLocal("local"), undefined);
    second.set({ role: "R3" });
    await send(5);
    assert.deepEqual(handled.at(-1), [5, "A", "R3"]);
    assert.equal(lookup.mock.callCount(), 3);
});

for (const [name, sid, sessionId] of [
    ["切换网关且连接编号相同", "B", 123],
    ["同一网关重新登录", "A", 456],
]) {
    test(name + "时，旧查询不能复用或覆盖新连接的缓存", async (t) => {
        const { login, send, lookup, delayNextLookup, handled, cached } = setup(t);
        const original = login("old", "A", 123);
        const release = delayNextLookup();
        const slow = send(1);
        login("new", sid, sessionId);
        const next = send(2);
        assert.equal(lookup.mock.callCount(), 2);
        await next;
        release(original.getSettings());
        await slow;
        assert.deepEqual(handled, [[2, sid, "new"]]);
        assert.equal(cached().sid, sid);
        assert.equal(cached().sessionId, sessionId);
        assert.equal(cached().get("role"), "new");
    });
}

test("查询期间前端再次更新 Session，使用返回的版本处理消息并缓存", async (t) => {
    const { login, send, lookup, delayNextLookup, handled, cached } = setup(t);
    const session = login("old");
    await send(1);
    const original = cached();
    session.set({ role: "next" });
    const release = delayNextLookup();
    const pending = send(2);
    session.set({ role: "latest" });
    release(session.getSettings());
    await pending;
    assert.deepEqual(handled, [
        [1, "A", "old"],
        [2, "A", "latest"],
    ]);
    assert.equal(cached(), original);
    assert.equal(cached().version, session.version);
    await send(3);
    assert.equal(lookup.mock.callCount(), 2);
});

test("同一连接的不同版本共用查询，返回旧版本时两条消息都处理，下次再刷新", async (t) => {
    const { login, send, lookup, delayNextLookup, handled, cached } = setup(t);
    const session = login("old");
    const snapshot = structuredClone(session.getSettings());
    const release = delayNextLookup();
    const first = send(1);
    session.set({ role: "new" });
    const second = send(2);
    release(snapshot);
    await Promise.all([first, second]);
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual(handled, [
        [1, "A", "old"],
        [2, "A", "old"],
    ]);
    assert.equal(cached().version, snapshot.version);
    await send(3);
    assert.equal(lookup.mock.callCount(), 2);
    assert.deepEqual(handled.at(-1), [3, "A", "new"]);
    assert.equal(cached().version, session.version);
});

for (const [name, result] of [
    ["连接编号不同", { sessionId: 456 }],
    ["前端已无该连接", null],
]) {
    test(name + "时删除缓存，跳过当前请求，下次重新拉取", async (t) => {
        const { login, send, delayNextLookup, handled, cached } = setup(t);
        const session = login("old", "A", 123);
        await send(1);
        assert.ok(cached());
        session.set({ role: "new" });
        const release = delayNextLookup();
        const pending = send(2);
        release(result && { ...session.getSettings(), ...result });
        await pending;
        assert.equal(cached(), undefined);
        assert.deepEqual(handled, [[1, "A", "old"]]);
        await send(3);
        assert.deepEqual(handled.at(-1), [3, "A", "new"]);
    });
}

test("关闭同步时，重登仍分配独立缓存，且不发起查询", async (t) => {
    const { login, send, lookup, cached } = setup(t, false);
    login("first");
    await send(1);
    cached().setLocal("local", 1);
    const second = login("second");
    await send(2);
    assert.equal(cached().sessionId, second.sessionId);
    assert.equal(cached().getLocal("local"), undefined);
    assert.equal(lookup.mock.callCount(), 0);
});
