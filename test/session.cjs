// 先编译框架，再运行 node --test test/session.cjs
const assert = require("node:assert/strict");
const test = require("node:test");
const { BackendServer } = require("../lib/components/backendServer");
const { FrontendServer } = require("../lib/components/frontendServer");
const { Session } = require("../lib/components/session");
const SessionRemote = require("../lib/sysRpc/frontend/sessionRemote").default;

function setup(t, sync = true) {
    // 在内存中连接前后端，保留实际转发帧和 Session 查询逻辑。
    const timer = t.mock.method(global, "setInterval", () => {});
    const handled = [];
    const app = {
        base: __dirname,
        serverType: "game",
        someconfig: { session: { noNeedSyncServerTypes: sync ? [] : ["game"] } },
        routeConfig2: [["game", "main", "read"]],
        rpcPool: { getSocket: () => ({}) },
        sysRpc: () => ({ frontend: { sessionRemote: remote } }),
        filter: { beforeFilter: async () => true, afterFilter() {} },
    };
    const backend = new BackendServer(app);
    timer.mock.restore();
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
    function login(role, sid = "A", sessionId) {
        current = new Session(sid, sessionId);
        current.uid = 42;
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
    return { login, send, lookup, delayNextLookup, handled, cached: () => backend.getSession(42) };
}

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

test("切换网关时即使连接编号相同，也不能复用旧查询", async (t) => {
    const { login, send, delayNextLookup, handled, cached } = setup(t);
    const original = login("old", "A", 123);
    const release = delayNextLookup();
    const slow = send(1);
    login("new", "B", 123);
    await send(2);
    release(original.getSettings());
    await slow;
    assert.deepEqual(handled, [[2, "B", "new"]]);
    assert.equal(cached().sid, "B");
});

test("同一连接开始新版本查询后，旧请求直接结束且不删除新缓存", async (t) => {
    const { login, send, delayNextLookup, handled, cached } = setup(t);
    const session = login("old");
    const snapshot = structuredClone(session.getSettings());
    const release = delayNextLookup();
    const slow = send(1);
    session.set({ role: "new" });
    await send(2);
    release(snapshot);
    await slow;
    assert.equal(cached().get("role"), "new");
    assert.deepEqual(handled, [[2, "A", "new"]]);
});

for (const [name, result] of [
    ["版本偏大", { version: 4 }],
    ["版本偏小", { version: 2 }],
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
