// 先编译框架，再运行 node --test test/cli.cjs
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const cli = require.resolve("../lib/cli.js");

function runNode(args, options = {}) {
    const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 8000, windowsHide: true, ...options });
    if (result.error) {
        throw result.error;
    }
    return result;
}

function setup(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mydog-cli-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, "config/sys"), { recursive: true });
    const run = (source, ...languages) => {
        fs.writeFileSync(path.join(cwd, "config/sys/route.ts"), source);
        return runNode([cli, "cmd", ...languages], { cwd });
    };
    return { cwd, run, cmd: path.join(cwd, "config/cmd.ts") };
}

test("帮助和版本查询返回 0，未知命令和参数错误返回 1", () => {
    for (const args of [["--help"], ["--version"], ["start", "--help"]]) {
        assert.equal(runNode([cli, ...args]).status, 0);
    }
    for (const args of [["unknown"], ["des", "unknown"], ["start", "-x"], ["start", "-e"], ["list", "-p", "invalid"]]) {
        const result = runNode([cli, ...args]);
        assert.equal(result.status, 1, args.join(" "));
        assert.match(result.stderr, /Error/);
    }
});

test("配置缺失、环境不存在、动态节点参数缺失或类型非法时返回 1", (t) => {
    const { cwd } = setup(t);
    fs.writeFileSync(path.join(cwd, "app.js"), `require(${JSON.stringify(require.resolve("../lib/mydogIndex"))}).createApp();`);
    const start = (...args) => runNode(["app.js", ...args], { cwd });
    assert.equal(start().status, 1);
    fs.writeFileSync(path.join(cwd, "config/sys/master.js"), 'exports.default = { development: { id: "master" } };');
    fs.writeFileSync(path.join(cwd, "config/sys/servers.js"), "exports.default = {};");
    fs.writeFileSync(path.join(cwd, "config/sys/route.js"), "exports.default = [];");
    assert.equal(start().status, 0);
    assert.equal(start("env=missing").status, 1);
    assert.equal(start("id=unknown").status, 1);
    assert.equal(start("id=game-1", "serverType=master", "host=127.0.0.1", "port=1234").status, 1);
    const result = runNode([cli, "start", "-e", "missing"], { cwd });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no such environment/);
});

test("mydog start 传递子进程退出码，其他节点成功和后台模式都不会覆盖失败", (t) => {
    const { cwd } = setup(t);
    fs.writeFileSync(path.join(cwd, "app.js"), 'if (process.argv.includes("id=bad")) process.exit(7); else setTimeout(() => process.exit(0), 100);');
    const start = (...args) => runNode([cli, "start", ...args], { cwd });
    assert.equal(start("ok").status, 0);
    assert.equal(start("bad", "ok").status, 7);
    const result = start("-d", "bad");
    assert.equal(result.status, 7);
    assert.doesNotMatch(result.stdout, /running in the background/);
    assert.match(result.stderr, /id=bad.*exit code 7/);
});

test("从包入口启动网关时默认使用 TCP，并保留显式指定的连接器", (t) => {
    const { cwd } = setup(t);
    fs.writeFileSync(path.join(cwd, "config/sys/master.js"), 'exports.default = { development: { id: "master" } };');
    fs.writeFileSync(path.join(cwd, "config/sys/route.js"), "exports.default = [];");
    const gate = { id: "gate-1", host: "127.0.0.1", port: 4000, clientPort: 4001, frontend: true };
    fs.writeFileSync(path.join(cwd, "config/sys/servers.js"), `exports.default = { development: { gate: [${JSON.stringify(gate)}] } };`);
    // 每种配置都从新进程加载包入口，避免模块缓存掩盖循环引用。
    const script = `
        const mydog = require(${JSON.stringify(require.resolve(".."))});
        const mode = process.argv.pop();
        const app = mydog.createApp();
        app.setConfig("recognizeToken", { useMonitor: false });
        if (mode === "heartbeat") app.setConfig("connector", { heartbeat: 60 });
        if (mode === "Tcp" || mode === "Ws") app.setConfig("connector", { connector: mydog.connector[mode] });

        const net = require("node:net");
        const http = require("node:http");
        const listen = net.Server.prototype.listen;
        net.Server.prototype.listen = function (port, ready) {
            return listen.call(this, 0, "127.0.0.1", () => {
                ready();
                if (port === app.serverInfo.clientPort) {
                    process.exit((this instanceof http.Server) === (mode === "Ws") ? 0 : 2);
                }
            });
        };
        app.start();`;
    fs.writeFileSync(path.join(cwd, "app.js"), script);
    for (const mode of ["default", "heartbeat", "Tcp", "Ws"]) {
        const result = runNode(["app.js", "id=gate-1", mode], { cwd });
        assert.equal(result.status, 0, mode + " " + result.stderr);
    }
});

test("TCP 和 WebSocket 监听端口占用时返回 1", () => {
    const script = `
        const net = require("node:net");
        const blocker = net.createServer().listen(0, "127.0.0.1", () => {
            const port = blocker.address().port;
            const listen = net.Server.prototype.listen;
            net.Server.prototype.listen = function (port, cb) { return listen.call(this, port, "127.0.0.1", cb); };
            const startCb = () => process.exit(2);
            if (process.argv[1] === "tcp") {
                require("./lib/components/tcpServer").default(port, false, startCb, () => {});
            } else {
                const { ConnectorWs } = require("./lib/connector/connectorProxyWs");
                new ConnectorWs({ app: { serverInfo: { clientPort: port }, routeConfig: [] }, config: {}, startCb });
            }
        });`;
    for (const type of ["tcp", "ws"]) {
        const result = runNode(["-e", script, type], { cwd: path.resolve(__dirname, "..") });
        assert.equal(result.status, 1, type);
        assert.match(result.stderr, /EADDRINUSE/);
    }
});

test("stop、remove、removeT 收到成功回执后返回 0，取消和断线返回 1", (t) => {
    const { cwd } = setup(t);
    // 用内存中的客户端替代 TCP 连接，禁止向实际服务发出管理命令。
    const mock = path.join(cwd, "mock-client.cjs");
    fs.writeFileSync(
        mock,
        `require("node:net").connect = () => { throw new Error("unexpected network connection"); };
        const tcp = require(${JSON.stringify(require.resolve("../lib/components/tcpClient"))});
        tcp.TcpClient = class extends require("node:events").EventEmitter {
            constructor(port, host, maxLen, noDelay, connected) {
                super();
                process.nextTick(connected);
            }
            send(packet) {
                const { reqId, msg } = JSON.parse(packet.subarray(4));
                if (!reqId) return;
                if (msg.func !== process.argv[2]) throw new Error("unexpected command");
                if (process.argv.includes("offline")) return this.emit("close", new Error("disconnected"));
                setImmediate(() => this.emit("data", Buffer.from(JSON.stringify({ reqId }))));
            }
        };`,
    );
    const request = (args, input = "y\n") => runNode(["-r", mock, cli, ...args], { cwd, input });
    for (const args of [["stop"], ["remove", "game-1"], ["removeT", "game"]]) {
        const result = request(args);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.match(result.stdout, /stopped|removed/);
    }
    const canceled = request(["stop"], "n\n");
    assert.equal(canceled.status, 1);
    assert.match(canceled.stderr, /canceled/);
    const disconnected = request(["remove", "offline"]);
    assert.equal(disconnected.status, 1);
    assert.match(disconnected.stderr, /disconnected/);
});

test("mydog cmd 按路由下标编号，单双引号混用时服务端和客户端顺序、注释一致", (t) => {
    const { cwd, run, cmd } = setup(t);
    fs.writeFileSync(
        path.join(cwd, "mydog_cli.js"),
        'exports.mydog_cmd = (languages, routes) => require("node:fs").writeFileSync("client.json", JSON.stringify({ languages, routes }));',
    );
    const result = run(
        `export default [
            'gate.main.login', // 登录
            // "disabled.main.skip",
            "game.main.read", // 读取
            "onNotice" // 推送
        ];`,
        "ts",
        "cs",
        "ts",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /build cmd ok/);
    const output = fs.readFileSync(cmd, "utf8");
    assert.match(output, /登录[\s\S]*gate_main_login = 0,/);
    assert.match(output, /game_main_read = 1,/);
    assert.match(output, /onNotice = 2,/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, "client.json"), "utf8")), {
        languages: ["ts", "cs"],
        routes: [
            { cmd: "gate.main.login", note: "登录" },
            { cmd: "game.main.read", note: "读取" },
            { cmd: "onNotice", note: "推送" },
        ],
    });
});

test("mydog cmd 支持单行数组、块注释、尾逗号和无插值的模板字符串", (t) => {
    const { run, cmd } = setup(t);
    const result = run("/* routes */ export default ['a', /* 'skip', */ `b`, \"c\",] as const;");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(cmd, "utf8"), "export const enum cmd {\n\ta = 0,\n\tb = 1,\n\tc = 2,\n}");
});

test("mydog cmd 遇到无法解析的路由时报告行号，不覆盖原文件或调用客户端生成器", (t) => {
    const { cwd, run, cmd } = setup(t);
    fs.writeFileSync(cmd, "original");
    fs.writeFileSync(path.join(cwd, "mydog_cli.js"), 'require("node:fs").writeFileSync("client.txt", "called");');
    for (const source of [
        "export default [\n'a',\n...more, 'b'];",
        "export default [\n'a',\n'b\"];",
        "export default [\n'a',\n`b${name}`];",
        "export default [\n'a',\n'b'",
        "export default [\n'a',\n, 'b'];",
        "export default [\n'a',\n'b' 'c'];",
        "export default [\n'a',\n'b'].concat(more);",
    ]) {
        const result = run(source);
        assert.equal(result.status, 1, source);
        assert.match(result.stderr, /route\.ts:3/);
        assert.doesNotMatch(result.stdout, /build cmd ok/);
        assert.equal(fs.readFileSync(cmd, "utf8"), "original");
        assert.equal(fs.existsSync(path.join(cwd, "client.txt")), false);
    }
});
