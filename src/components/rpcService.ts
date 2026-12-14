/**
 * rpc connection management, sending rpc messages
 */


import * as fs from "fs";
import * as path from "path";
import Application from "../application";
import * as appUtil from "../util/appUtil";
import * as define from "../util/define";
import { I_rpcMsg, loggerLevel } from "../util/interfaceDefine";

let app: Application;
let userMsgHandler: { [filename: string]: any } = {};
let sysMsgHandler: { [filename: string]: any } = {};
let timeoutUtil: RpcTimeoutUtil = null as any;
let errStack = false;

// serverType -> remote 文件 -> 方法
type RpcService<T> = Record<string, Record<string, T>>;
type RpcTree<T> = Record<string, RpcService<T>>;
type RpcMethod = (...args: any[]) => Promise<any> | undefined;

interface RpcProxies {
    request?: Rpc;
    notify?: Rpc;
    sysRequest?: MyDogSysRpc;
    sysNotify?: MyDogSysRpc;
}

const proxyCache = new Map<string, RpcProxies>();


const enum e_awaitRpcErrType {
    timeout = "rpc_timeout",
    error = "rpc_error",
}

/**
 * init
 * @param _app 
 */
export function init(_app: Application) {
    app = _app;
    proxyCache.clear();
    timeoutUtil = new RpcTimeoutUtil()
    new rpc_create();
}

export function rpcOnNewSocket(sid: string) {
    timeoutUtil.rpcOnNewSocket(sid);
}


/**
 * Process rpc messages
 * 
 *     [1]     [...]
 *   msgType   msgBuf
 */
export async function handleMsgAwait(sid: string, bufAll: Buffer) {
    const msgAll: { head: I_rpcMsg, data: any } = JSON.parse(bufAll.subarray(1).toString());
    const rpcMsg: I_rpcMsg = msgAll.head;
    const msg = msgAll.data;

    if (!rpcMsg.cmd) {
        // 收到 rpc 回调
        const timeout = timeoutUtil.delRpcTimeout(rpcMsg.id as number);
        if (timeout) {
            if (rpcMsg.err) {
                timeout.rejectErr(e_awaitRpcErrType.error);
            } else {
                timeout.resolve(msg);
            }
        }
    } else {
        // 收到rpc调用
        let cmd = (rpcMsg.cmd as string).split('.');
        let data = null;
        let hasErr = false;
        try {
            const handlerObj = rpcMsg.isSys ? sysMsgHandler : userMsgHandler;
            data = await handlerObj[cmd[0]][cmd[1]](...msg);
        } catch (err: any) {
            hasErr = true;
            app.logger(loggerLevel.error, err);
        }
        if (!rpcMsg.id) {
            // notify 为 true 的通知类rpc， 不需要回调
            return;
        }
        if (data === undefined) {
            data = null;
        }
        let bufEnd = timeoutUtil.getRpcMsg({ "id": rpcMsg.id, "err": hasErr ? 1 : undefined }, data);
        timeoutUtil.sendTo(sid, null, bufEnd);
    }
}

/**
 * rpc structure
 */
class rpc_create {
    private readonly userCommands: RpcTree<IRpcCmd> = {};
    private readonly sysCommands: RpcTree<IRpcCmd> = {};

    constructor() {
        this.loadRemoteMethod();
        this.loadSysRemoteMethod();
    }

    loadRemoteMethod() {
        let self = this;
        app.rpc = this.rpcFunc.bind(this);
        let dirName = path.join(app.base, define.some_config.File_Dir.Servers);
        let exists = fs.existsSync(dirName);
        if (!exists) {
            return;
        }
        let thisSvrHandler: { "filename": string, "con": any }[] = [];
        fs.readdirSync(dirName).forEach(function (serverName) {
            let needRpc = !app.noRpcMatrix[appUtil.getNoRpcKey(app.serverType, serverName)];
            if (!needRpc && serverName !== app.serverType) {
                return;
            }
            let remoteDirName = path.join(dirName, serverName, '/remote');
            let exists = fs.existsSync(remoteDirName);
            if (exists) {
                if (needRpc) {
                    self.userCommands[serverName] = {};
                }
                fs.readdirSync(remoteDirName).forEach(function (fileName) {
                    if (!fileName.endsWith(".js")) {
                        return;
                    }
                    let fileBasename = path.basename(fileName, '.js');
                    let remote = require(path.join(remoteDirName, fileName));
                    if (remote.default && typeof remote.default === "function") {
                        if (needRpc) {
                            self.userCommands[serverName][fileBasename] = self.collectMethods(0, serverName, fileBasename, remote.default.prototype);
                        }
                        if (serverName === app.serverType) {
                            thisSvrHandler.push({ "filename": fileBasename, "con": remote.default });
                        }
                    }
                });
            }
        });
        for (let one of thisSvrHandler) {
            userMsgHandler[one.filename] = new one.con(app);
        }
    }

    loadSysRemoteMethod() {
        let self = this;
        app.sysRpc = this.sysRpcFunc.bind(this);
        let dirName = path.join(__dirname, "../sysRpc");
        let exists = fs.existsSync(dirName);
        if (!exists) {
            return;
        }
        let thisSvrHandler: { "filename": string, "con": any }[] = [];

        const meServerName = app.frontend ? "frontend" : "backend";
        fs.readdirSync(dirName).forEach(function (serverName) {
            let remoteDirName = path.join(dirName, serverName);
            let exists = fs.existsSync(remoteDirName);
            if (exists) {
                self.sysCommands[serverName] = {};
                fs.readdirSync(remoteDirName).forEach(function (fileName) {
                    if (!fileName.endsWith(".js")) {
                        return;
                    }
                    let fileBasename = path.basename(fileName, '.js');
                    let remote = require(path.join(remoteDirName, fileName));
                    if (remote.default && typeof remote.default === "function") {
                        self.sysCommands[serverName][fileBasename] = self.collectMethods(1, serverName, fileBasename, remote.default.prototype);
                        if (serverName === meServerName) {
                            thisSvrHandler.push({ "filename": fileBasename, "con": remote.default });
                        }
                    }
                });
            }
        });
        for (let one of thisSvrHandler) {
            sysMsgHandler[one.filename] = new one.con(app);
        }
    }

    // 启动时只收集命令，所有目标服共享这些描述。
    private collectMethods(isSys: number, serverType: string, filename: string, proto: any) {
        const methods: Record<string, IRpcCmd> = {};
        for (const field of Object.getOwnPropertyNames(proto)) {
            if (field !== "constructor" && typeof proto[field] === "function") {
                methods[field] = { isSys, serverType, file_method: filename + "." + field };
            }
        }
        return methods;
    }

    rpcFunc(serverId: string, notify = false): Rpc {
        const proxies = this.getProxies(serverId);
        const key = notify ? "notify" : "request";
        if (!proxies[key]) {
            proxies[key] = this.createProxy<Rpc>(this.userCommands, serverId, notify);
        }
        return proxies[key];
    }

    sysRpcFunc(serverId: string, notify = false): MyDogSysRpc {
        const proxies = this.getProxies(serverId);
        const key = notify ? "sysNotify" : "sysRequest";
        if (!proxies[key]) {
            proxies[key] = this.createProxy<MyDogSysRpc>(this.sysCommands, serverId, notify);
        }
        return proxies[key];
    }

    private getProxies(serverId: string): RpcProxies {
        let proxies = proxyCache.get(serverId);
        if (!proxies) {
            proxies = {};
            // 未注册的目标仍可走离线消息队列，避免永久缓存临时 ID。
            if (serverId === "*" || serverId === app.serverId || app.getServerById(serverId)) {
                proxyCache.set(serverId, proxies);
            }
        }
        return proxies;
    }

    private createProxy<T>(commands: RpcTree<IRpcCmd>, serverId: string, notify: boolean): T {
        const proxy: RpcTree<RpcMethod> = {};
        for (const [serverType, files] of Object.entries(commands)) {
            // 首次访问某类服务时才绑定该类型的方法，之后直接读取已绑定的对象。
            Object.defineProperty(proxy, serverType, {
                enumerable: true,
                configurable: true,
                get: () => {
                    const service = this.bindService(files, serverId, notify);
                    Object.defineProperty(proxy, serverType, { value: service, enumerable: true });
                    return service;
                }
            });
        }
        return proxy as T;
    }

    private bindService(files: RpcService<IRpcCmd>, serverId: string, notify: boolean): RpcService<RpcMethod> {
        const service: RpcService<RpcMethod> = {};
        for (const [file, methods] of Object.entries(files)) {
            const remote: Record<string, RpcMethod> = {};
            for (const [method, cmd] of Object.entries(methods)) {
                // 固定目标和调用方式，嵌套调用或跨 await 保存方法都不会改变它们。
                remote[method] = (...args) => this.send(serverId, notify, cmd, args);
            }
            service[file] = remote;
        }
        return service;
    }

    send(sid: string, notify: boolean, cmd: IRpcCmd, args: any[]): Promise<any> | undefined {
        if (sid === "*") {
            if (cmd.isSys) {
                app.logger(loggerLevel.error, "mydogSysRpc cannot sendT");
                return;
            }
            this.sendT(cmd, args);
            return;
        }
        return this.sendAwait(sid, notify, cmd, args);
    }

    /** 发送给某一类型的服务器 */
    sendT(cmd: IRpcCmd, args: any[]) {
        let servers = app.getServersByType(cmd.serverType);
        if (servers.length === 0) {
            return;
        }

        let bufEnd: { "head": Buffer, "msg": Buffer } = null;
        for (let one of servers) {
            if (one.id === app.serverId) {
                timeoutUtil.sendRpcMsgToSelfAwait(cmd, args, true);
            } else {
                if (!bufEnd) {
                    bufEnd = timeoutUtil.getRpcMsg({ "cmd": cmd.file_method }, args);
                }
                timeoutUtil.sendTo(one.id, null, bufEnd);
            }
        }
    }

    /** await 形式，发送给某一服务器 */
    sendAwait(sid: string, notify: boolean, cmd: IRpcCmd, args: any[]): Promise<any> | undefined {
        if (sid === app.serverId) {
            return timeoutUtil.sendRpcMsgToSelfAwait(cmd, args, notify);
        }

        let rpcMsg: I_rpcMsg = {
            "cmd": cmd.file_method,
        };
        if (cmd.isSys) {
            rpcMsg.isSys = 1;
        }
        let promise: Promise<any> = undefined as any;
        let rpcTimeout: RpcTimeoutInfo = null as any;
        if (!notify) {
            let resolveFunc: Function = null as any;
            let rejectFunc: Function = null as any;
            promise = new Promise((resolve, reject) => {
                resolveFunc = resolve;
                rejectFunc = reject;
            });

            const rpcError = errStack ? new MydogRpcError() : null;
            rpcTimeout = timeoutUtil.createRpcTimeout(resolveFunc, rejectFunc, rpcError, cmd, sid);
            rpcMsg.id = rpcTimeout.id;
        }

        const buffEnd = timeoutUtil.getRpcMsg(rpcMsg, args);
        if (rpcTimeout) {
            timeoutUtil.addRpcTimeTimeout(rpcTimeout);
        }
        timeoutUtil.sendTo(sid, rpcTimeout, buffEnd);
        return promise;
    }



}

class RpcTimeoutUtil {
    private rpcId = 1;  // Must start from 1, not 0
    private rpcRequest = new Map<number, RpcTimeoutInfo>(); // id -> any
    private rpcRequestBySeconds = new Map<number, Set<number>>(); // seconds -> id 列表

    private rpcTimeMax: number = 10; //overtime time
    private outTime = 0;    // Current time + timeout   超时时间（时间戳 秒）

    private msgCacheCountMax = 50000; // 最大缓存消息个数
    private msgCacheSizeMax = 64 * 1024 * 1024; // 最大缓存消息字节数

    private nowCacheSize = 0;

    private msgCacheList: IRpcMsgCache[] = []; // 缓存的消息列表

    constructor() {
        this.init();
    }

    private init() {
        let rpcConfig = app.someconfig.rpc || {};
        let rpcMsgCacheCount = Math.floor(rpcConfig.rpcMsgCacheCount);
        if (rpcMsgCacheCount >= 0) {
            this.msgCacheCountMax = rpcMsgCacheCount;
        }

        let rpcMsgCacheSize = Math.floor(rpcConfig.rpcMsgCacheSize);
        if (rpcMsgCacheSize >= 0) {
            this.msgCacheSizeMax = rpcMsgCacheSize;
        }

        let timeout = Math.floor(rpcConfig.timeout || 0) || 0;
        if (timeout >= 5) {
            this.rpcTimeMax = timeout;
        }

        if (rpcConfig.errStack) {
            errStack = true;
        }


        this.tick();
    }

    private tick() {
        try {
            this.outTime = Math.floor(Date.now() / 1000 + this.rpcTimeMax);

            this.checkMsgCacheTimeout();
            this.checkRpcTimeout();
        } finally {
            setTimeout(() => {
                this.tick();
            }, 1000)
        }
    }


    private getRpcId() {
        let findCnt = 0;
        while (findCnt < 1000000) {
            this.rpcId++;
            if (this.rpcId > 999999999) {
                this.rpcId = 1;
            }
            if (!this.rpcRequest.has(this.rpcId)) {
                return this.rpcId;
            }
            findCnt++;
        }
        throw new Error("rpcId exhausted, too many in-flight requests");
    }

    createRpcTimeout(resolve: Function, reject: Function, rpcErr: MydogRpcError, rpcCmd: IRpcCmd, sid: string) {
        const data = new RpcTimeoutInfo(this.getRpcId(), resolve, reject, this.outTime, rpcErr, rpcCmd, sid);

        return data;
    }

    addRpcTimeTimeout(data: RpcTimeoutInfo) {
        this.rpcRequest.set(data.id, data);

        let set = this.rpcRequestBySeconds.get(data.time);
        if (!set) {
            set = new Set();
            this.rpcRequestBySeconds.set(data.time, set);
        }
        set.add(data.id)
    }

    delRpcTimeout(id: number): RpcTimeoutInfo {
        const data = this.rpcRequest.get(id);
        if (!data) {
            return null as any;
        }
        this.rpcRequest.delete(id);
        this.rpcRequestBySeconds.get(data.time)?.delete(data.id);

        return data;
    }

    /** 检测缓存的消息是否过多 */
    private checkMsgCacheCountSize() {
        if (this.msgCacheList.length <= this.msgCacheCountMax && this.nowCacheSize <= this.msgCacheSizeMax) {
            return;
        }

        let deleteCount = this.msgCacheList.length - this.msgCacheCountMax + 500;

        if (this.nowCacheSize > this.msgCacheSizeMax) {
            let tmpSize = this.nowCacheSize - this.msgCacheSizeMax + 1 * 1024 * 1024;
            let delCnt2 = 0;
            for (const one of this.msgCacheList) {
                delCnt2++;
                tmpSize -= one.buf.head.length + one.buf.msg.length;
                if (tmpSize <= 0) {
                    break;
                }
            }
            deleteCount = Math.max(deleteCount, delCnt2);
        }

        const delList = this.msgCacheList.splice(0, deleteCount);
        for (let one of delList) {
            this.nowCacheSize -= one.buf.head.length + one.buf.msg.length;

            if (one.rpcTimeout) {
                this.delRpcTimeout(one.rpcTimeout.id);
                this.timeoutCall(one.rpcTimeout);
            }
        }
    }

    /** 检测缓存的消息超时 */
    private checkMsgCacheTimeout() {
        const nowSeconds = Math.floor(Date.now() / 1000);

        let deleteCount = 0;
        let delSize = 0;
        for (let one of this.msgCacheList) {
            if (nowSeconds >= one.time) {
                deleteCount++;
                delSize += one.buf.head.length + one.buf.msg.length;
            } else {
                break;
            }
        }
        if (deleteCount > 0) {
            this.nowCacheSize -= delSize;

            const delList = this.msgCacheList.splice(0, deleteCount);
            for (let one of delList) {
                if (one.rpcTimeout) {
                    this.delRpcTimeout(one.rpcTimeout.id);
                    this.timeoutCall(one.rpcTimeout);
                }
            }
        }
    }

    /** 检测 rpc 超时 */
    private checkRpcTimeout() {
        let nowSeconds = Math.floor(Date.now() / 1000);

        for (const [seconds, set] of this.rpcRequestBySeconds) {
            if (nowSeconds < seconds) {
                continue;
            }
            this.rpcRequestBySeconds.delete(seconds);

            for (const id of set) {
                const one = this.rpcRequest.get(id);
                if (one) {
                    this.rpcRequest.delete(id);
                    this.timeoutCall(one);
                }
            }

        }
    }


    timeoutCall(one: RpcTimeoutInfo) {
        if (one) {
            one.rejectErr(e_awaitRpcErrType.timeout);
        }

    }


    sendTo(sid: string, rpcTimeout: RpcTimeoutInfo | null, buf: { head: Buffer, msg: Buffer }) {
        let socket = app.rpcPool.getSocket(sid);
        if (socket) {
            socket.send(buf.head, buf.msg);
            return;
        }
        // 注意：这里超时时间需要更短，以防连接后发送出去来不及等待返回。同时在检测超时的时候，需要早于 rpcRequestBySeconds 检测
        this.msgCacheList.push({ "sid": sid, "rpcTimeout": rpcTimeout, "buf": buf, "time": this.outTime - 3 });
        this.nowCacheSize += buf.head.length + buf.msg.length;
        this.checkMsgCacheCountSize();
    }



    rpcOnNewSocket(sid: string) {
        if (this.msgCacheList.length === 0) {
            return;
        }

        const sendList: IRpcMsgCache[] = [];
        let writeIdx = 0;

        for (let idx = 0; idx < this.msgCacheList.length; idx++) {
            const one = this.msgCacheList[idx];
            if (one.sid === sid) {
                sendList.push(one);
                this.nowCacheSize -= one.buf.head.length + one.buf.msg.length;
            } else {
                this.msgCacheList[writeIdx] = one;
                writeIdx++;
            }
        }

        if (sendList.length === 0) {
            return;
        }

        this.msgCacheList.length = writeIdx;  // 截断

        for (let one of sendList) {
            this.sendTo(sid, one.rpcTimeout, one.buf);
        }
    }


    /**
     * Send rpc message to this server await
     */
    sendRpcMsgToSelfAwait(cmd: IRpcCmd, argsOrginal: any[], notify: boolean): Promise<any> | undefined {

        const handlerObj = cmd.isSys ? sysMsgHandler : userMsgHandler;
        let args = JSON.parse(JSON.stringify(argsOrginal));
        if (notify) {
            setImmediate(() => {
                let route = cmd.file_method.split('.');
                let file = handlerObj[route[0]];
                file[route[1]](...args);
            });
            return;
        }

        let resolveFunc: Function = null as any;
        let rejectFunc: Function = null as any;
        let promise = new Promise((resolve, reject) => {
            resolveFunc = resolve;
            rejectFunc = reject;
        });

        const rpcError = errStack ? new MydogRpcError() : null;
        const timeoutInfo = this.createRpcTimeout(resolveFunc, rejectFunc, rpcError, cmd, app.serverId);
        this.addRpcTimeTimeout(timeoutInfo);
        const rpcId = timeoutInfo.id;

        setImmediate(async () => {
            let route = cmd.file_method.split('.');
            let file = handlerObj[route[0]];
            let data: any = null;
            let hasErr = false;
            try {
                data = await file[route[1]](...args);
                if (data === undefined) {
                    data = null;
                }
                data = JSON.parse(JSON.stringify(data));
            } catch (err: any) {
                hasErr = true;
                app.logger(loggerLevel.error, err);
            }

            const timeout = this.delRpcTimeout(rpcId);
            if (!timeout) {
                return;
            }
            if (hasErr) {
                timeout.rejectErr(e_awaitRpcErrType.error);
            } else {
                timeout.resolve(data);
            }
        });

        return promise;
    }

    getRpcMsg(head: I_rpcMsg, data: any) {
        let msgBuf = Buffer.from(JSON.stringify({ head, data }));
        let headBuff = Buffer.allocUnsafe(5);
        headBuff.writeUInt32BE(msgBuf.length + 1, 0);
        headBuff.writeUInt8(define.Rpc_Msg.rpcMsgAwait, 4);
        return { head: headBuff, msg: msgBuf };
    }

}






export class MydogRpcError extends Error {
    name = "MydogRpcError";
    constructor(message?: string) {
        super(message);
    }

    setMsg(message: string) {
        this.message = message;
    }
}

export interface IRpcCmd {
    "isSys": number,
    "serverType": string,
    "file_method": string,
}

class RpcTimeoutInfo {
    id: number;
    resolve: Function;
    private reject: Function;    // when await call, reject function
    time: number;
    rpcErr: MydogRpcError | null;
    private cmd: IRpcCmd;
    private sid: string;

    constructor(id: number, resolve: Function, reject: Function, time: number, rpcErr: MydogRpcError | null, cmd: IRpcCmd, sid: string) {
        this.id = id;
        this.resolve = resolve;
        this.reject = reject;
        this.time = time;
        this.rpcErr = rpcErr;
        this.cmd = cmd;
        this.sid = sid;
    }

    rejectErr(errType: e_awaitRpcErrType) {
        let rpcErr = this.rpcErr;
        if (!rpcErr) {
            rpcErr = new MydogRpcError();
        }
        const msg = errType + "  " + this.cmd.serverType + "." + this.cmd.file_method + " -> " + this.sid;
        rpcErr.setMsg(msg);
        this.reject(rpcErr)
    }
}

interface IRpcMsgCache {
    "sid": string,
    "rpcTimeout": RpcTimeoutInfo | null,
    "buf": { head: Buffer, msg: Buffer },
    "time": number, // 超时时间戳
}