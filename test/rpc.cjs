// 先编译框架，再运行 node --test test/rpc.cjs
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const rpc = require("../lib/components/rpcService");
const { RpcSocketPool } = require("../lib/components/rpcSocketPool");
const { RpcClientSocket } = require("../lib/components/rpcClient");
const rpcServer = require("../lib/components/rpcServer");
const tcpServer = require("../lib/components/tcpServer");

function frame(type, body) {
    return Buffer.concat([Buffer.from([type]), Buffer.from(JSON.stringify(body))]);
}

function setup(t) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "mydog-rpc-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const remote = path.join(base, "servers/gate/remote");
    fs.mkdirSync(remote, { recursive: true });
    fs.writeFileSync(path.join(remote, "main.js"), "exports.default = class { echo(value) { return value; } };");
    const app = {
        base,
        serverId: "M",
        serverType: "gate",
        serverInfo: { port: 0 },
        frontend: true,
        noRpcMatrix: {},
        someconfig: { recognizeToken: { serverToken: "test" } },
        rpcPool: new RpcSocketPool(),
        getServerById: (id) => ({ id }),
        getSession: () => null,
        logger() {},
    };
    rpc.init(app);

    // 保留真实的 RPC 发送队列，每次底层写入单独记录一批消息。
    const writes = [];
    const socket = new EventEmitter();
    socket.send = (buf) => {
        if (buf[4] === 1) return; // 注册响应
        const batch = [];
        for (let offset = 0; offset < buf.length; ) {
            const end = offset + 4 + buf.readUInt32BE(offset);
            assert.equal(buf[offset + 4], 6);
            batch.push(JSON.parse(buf.subarray(offset + 5, end)));
            offset = end;
        }
        writes.push(batch);
    };
    function accept() {
        t.mock.method(tcpServer, "default", (port, noDelay, ready, onClient) => onClient(socket));
        rpcServer.start(app, () => {});
        socket.emit("data", frame(1, { id: "A", serverType: "gate", serverToken: "test" }));
        assert.ok(app.rpcPool.getSocket("A"));
    }
    return { app, writes, socket, accept };
}

test("普通 RPC 定时发送，系统请求立即按入队顺序发出整批消息", async (t) => {
    const { app, writes, accept } = setup(t);
    accept();
    const notify = app.rpc("A", true).gate.main.echo;
    notify("first");
    assert.equal(writes.length, 0);
    const result = app.sysRpc("A").frontend.sessionRemote.getSession(42, 123);
    assert.equal(writes.length, 1);
    assert.deepEqual(
        writes[0].map((msg) => msg.head.cmd),
        ["main.echo", "sessionRemote.getSession"],
    );
    const { id, isSys } = writes[0][1].head;
    assert.equal(isSys, 1);
    await rpc.handleMsgAwait("A", frame(6, { head: { id }, data: "ok" }));
    assert.equal(await result, "ok");

    notify("later");
    t.mock.timers.tick(32);
    assert.equal(writes.length, 1);
    t.mock.timers.tick(1);
    assert.deepEqual(writes[1], [{ head: { cmd: "main.echo" }, data: ["later"] }]);
});

test("系统 RPC 成功和错误响应立即发送，普通响应仍排队", async (t) => {
    const { writes, accept } = setup(t);
    accept();
    const receive = (head) => rpc.handleMsgAwait("A", frame(6, { head, data: [42] }));
    await receive({ cmd: "main.echo", id: 1 });
    assert.equal(writes.length, 0);
    await receive({ cmd: "sessionRemote.getSession", id: 2, isSys: 1 });
    assert.deepEqual(writes, [
        [
            { head: { id: 1 }, data: 42 },
            { head: { id: 2 }, data: null },
        ],
    ]);
    await receive({ cmd: "sessionRemote.missing", id: 3, isSys: 1 });
    assert.deepEqual(writes[1], [{ head: { id: 3, err: 1 }, data: null }]);
});

test("重连后系统通知仍立即发送，先发出排在它前面的普通消息", (t) => {
    const { app, writes, socket } = setup(t);
    app.rpc("Z", true).gate.main.echo("first");
    app.sysRpc("Z", true).backend.test.test("second");
    assert.equal(writes.length, 0);
    t.mock.method(RpcClientSocket.prototype, "doConnect", () => {});
    const client = new RpcClientSocket(app, { id: "Z", serverType: "game" });
    client.socket = socket;
    app.rpcPool.addSocket("Z", client);
    assert.deepEqual(writes, [
        [
            { head: { cmd: "main.echo" }, data: ["first"] },
            { head: { cmd: "test.test", isSys: 1 }, data: ["second"] },
        ],
    ]);
});
