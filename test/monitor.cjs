// 先编译框架，再运行 node --test test/monitor.cjs
const assert = require("node:assert/strict");
const test = require("node:test");
const { monitor_client_proxy: Monitor } = require("../lib/components/monitor");

function server(id, port = 4001) {
    return { id, serverType: "game", host: "127.0.0.1", port };
}

function setup(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Monitor.prototype, "doConnect", () => {});
    const servers = new Map();
    const removed = [];
    const monitor = new Monitor({
        logger() {},
        addServer(info) {
            servers.set(info.id, info);
        },
        removeServer(id) {
            removed.push(id);
            servers.delete(id);
        },
    });
    return { monitor, servers, removed };
}

test("首次同步和正常运行期间的增删立即生效", (t) => {
    const { monitor, servers, removed } = setup(t);
    monitor.syncAllServers({ all: [server("A"), server("B")] });
    assert.equal(servers.size, 2);
    monitor.updateServers({ update: [server("C")], del: ["B"] });
    assert.ok(servers.has("C"));
    assert.deepEqual(removed, ["B"]);
});

test("重连后固定等待 35 秒，到期后恢复正常删除", (t) => {
    const { monitor, removed } = setup(t);
    monitor.syncAllServers({ all: [server("A"), server("B")] });
    monitor.syncAllServers({ all: [server("A")] });
    t.mock.timers.tick(34999);
    assert.deepEqual(removed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(removed, ["B"]);
    monitor.updateServers({ update: [], del: ["A"] });
    assert.deepEqual(removed, ["B", "A"]);
});

test("晚注册的节点取消删除，新增和更新立即生效且不延长等待时间", (t) => {
    const { monitor, servers, removed } = setup(t);
    monitor.syncAllServers({ all: [server("A"), server("B"), server("C")] });
    monitor.syncAllServers({ all: [server("A"), server("D")] });
    t.mock.timers.tick(15000);
    assert.deepEqual(removed, []);
    assert.ok(servers.has("D"));
    monitor.updateServers({ update: [server("B"), server("E")], del: [] });
    assert.ok(servers.has("E"));
    t.mock.timers.tick(19000);
    monitor.updateServers({ update: [server("D", 4101)], del: [] });
    assert.equal(servers.get("D").port, 4101);
    t.mock.timers.tick(999);
    assert.deepEqual(removed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(removed, ["C"]);
    assert.ok(servers.has("B"));
});

test("中途再断线时取消旧计时，断线期间不删节点，收到全量列表后重新等 35 秒", (t) => {
    const { monitor, removed } = setup(t);
    monitor.syncAllServers({ all: [server("A"), server("B")] });
    monitor.syncAllServers({ all: [server("A")] });
    t.mock.timers.tick(10000);
    monitor.onClose();
    t.mock.timers.tick(60000);
    assert.deepEqual(removed, []);
    monitor.syncAllServers({ all: [server("A")] });
    t.mock.timers.tick(34999);
    assert.deepEqual(removed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(removed, ["B"]);
});

test("连续重连按最后一次全量同步计时，期间先删除又注册的节点不会被移除", (t) => {
    const { monitor, removed } = setup(t);
    monitor.syncAllServers({ all: [server("A"), server("B"), server("C")] });
    monitor.syncAllServers({ all: [server("A")] });
    t.mock.timers.tick(20000);
    monitor.syncAllServers({ all: [server("A"), server("B")] });
    monitor.updateServers({ update: [], del: ["B"] });
    t.mock.timers.tick(20000);
    assert.deepEqual(removed, []);
    monitor.updateServers({ update: [server("B")], del: [] });
    t.mock.timers.tick(15000);
    assert.deepEqual(removed, ["C"]);
});
