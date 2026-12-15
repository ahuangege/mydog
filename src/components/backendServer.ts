import * as fs from "fs";
import * as path from "path";
import Application from "../application";
import * as define from "../util/define";
import { loggerLevel } from "../util/interfaceDefine";
import { encodeRemoteData } from "./msgCoder";

import * as protocol from "../connector/protocol";
import { Session, initSessionApp } from "./session";
import { I_encodeDecodeConfig } from "../mydog";

interface SessionFetch {
    sid: string;
    sessionId: number;
    version: number;
    promise?: Promise<Session>;
}

export class BackendServer {
    private app: Application;
    private msgHandler: { [filename: string]: any } = {};
    private sessionMap = new Map<number, Session>();
    private sessionFetchingMap = new Map<number, SessionFetch>();
    private sessionExpireMap = new Map<number, Set<number>>(); // 每5秒一个桶
    private expireTime = 0; // session 过期时间
    private needSession = true; // 是否需要同步前端session
    private expireSeconds = 0; // 过期时长
    private maxCacheCount = 0; // 最大缓存session个数

    constructor(app: Application) {
        this.app = app;
        initSessionApp(this.app);
        protocol.init(this.app);
        let defaultEncodeDecode: Required<I_encodeDecodeConfig> = protocol.default_encodeDecode;
        let encodeDecodeConfig = this.app.someconfig.encodeDecode || {};
        this.app.protoEncode = encodeDecodeConfig.protoEncode || defaultEncodeDecode.protoEncode;
        this.app.msgEncode = encodeDecodeConfig.msgEncode || defaultEncodeDecode.msgEncode;
        this.app.protoDecode = encodeDecodeConfig.protoDecode || defaultEncodeDecode.protoDecode;
        this.app.msgDecode = encodeDecodeConfig.msgDecode || defaultEncodeDecode.msgDecode;

        const sessionCfg = this.app.someconfig.session || {};
        if (sessionCfg.noNeedSyncServerTypes && sessionCfg.noNeedSyncServerTypes.includes(this.app.serverType)) {
            this.needSession = false;
        }

        this.expireSeconds = Math.max(sessionCfg.expireSeconds || 0, 15);
        this.maxCacheCount = Math.max(sessionCfg.maxCacheCount || 0, 3000);

        this.loadHandler();

        setInterval(() => {
            this.checkExpire();
        }, 1000);
        this.checkExpire();
    }

    /**
     * Back-end server load routing processing
     */
    private loadHandler() {
        let dirName = path.join(this.app.base, define.some_config.File_Dir.Servers, this.app.serverType, "handler");
        let exists = fs.existsSync(dirName);
        if (exists) {
            let self = this;
            fs.readdirSync(dirName).forEach(function (filename) {
                if (!filename.endsWith(".js")) {
                    return;
                }
                let name = path.basename(filename, ".js");
                let handler = require(path.join(dirName, filename));
                if (handler.default && typeof handler.default === "function") {
                    self.msgHandler[name] = new handler.default(self.app);
                }
            });
        }
    }

    /**
     * The back-end server receives the client message forwarded by the front-end server
     */
    async handleMsg(id: string, msg: Buffer) {
        const cmd = msg.readUInt16BE(1);
        const uid = msg.readUint32BE(3);
        const version = msg.readUint32BE(7);
        const sessionId = msg.readUInt32BE(11);
        const data = this.app.msgDecode(cmd, msg.subarray(15));
        const cmdArr = this.app.routeConfig2[cmd];

        let session = this.getSession(uid);
        if (session && (session.sid !== id || session.sessionId !== sessionId)) {
            // 旧 handler 可能仍持有该对象，不能把它改成新连接的 Session。
            this.delSession(session);
            session = null;
        }

        if (this.needSession && (!session || session.version !== version)) {
            session = await this.fetchSession(uid, id, sessionId, version);
            if (!session || session !== this.getSession(uid) || session.version !== version) {
                return;
            }
        } else if (!session) {
            session = new Session(id, sessionId);
            session.uid = uid;
            this.addSession(session);
        }

        this.updateSession(session);

        const ok = await this.app.filter.beforeFilter(cmd, data, session);
        if (!ok) {
            return;
        }
        const rsp = await this.msgHandler[cmdArr[1]][cmdArr[2]](data, session);
        if (rsp) {
            const socket = this.app.rpcPool.getSocket(id);
            if (socket) {
                let buf = this.app.protoEncode(cmd, rsp);
                let bufHead = encodeRemoteData([session.uid], buf.head.length + buf.msg.length);
                socket.send(bufHead, buf.head, buf.msg);
            }
        }
        this.app.filter.afterFilter(cmd, rsp, session);
    }

    /**
     * The back-end server sends a message to the client
     */
    sendMsgByUidSid(cmd: number, msg: any, uidsid: { uid: number; sid: string }[]) {
        if (uidsid.length === 0) {
            return;
        }
        const groups: { [sid: string]: number[] } = {};
        for (const one of uidsid) {
            if (!one.sid) {
                continue;
            }
            let group = groups[one.sid];
            if (!group) {
                group = [];
                groups[one.sid] = group;
            }
            group.push(one.uid);
        }
        let app = this.app;
        let msgBuf: { head: Buffer; msg: Buffer } = null as any;
        for (const sid in groups) {
            const socket = app.rpcPool.getSocket(sid);
            if (!socket) {
                continue;
            }
            if (!msgBuf) {
                msgBuf = app.protoEncode(cmd, msg);
            }
            const headBuf = encodeRemoteData(groups[sid], msgBuf.head.length + msgBuf.msg.length);
            socket.send(headBuf, msgBuf.head, msgBuf.msg);
        }
    }

    /**
     * The back-end server sends a message to the client
     */
    sendMsgByGroup(cmd: number, msg: any, group: { [sid: string]: number[] }) {
        let app = this.app;
        let msgBuf: { head: Buffer; msg: Buffer } = null as any;
        for (const sid in group) {
            if (!sid) {
                continue;
            }
            if (group[sid].length === 0) {
                continue;
            }
            const socket = app.rpcPool.getSocket(sid);
            if (!socket) {
                continue;
            }
            if (!msgBuf) {
                msgBuf = app.protoEncode(cmd, msg);
            }
            let headBuf = encodeRemoteData(group[sid], msgBuf.head.length + msgBuf.msg.length);
            socket.send(headBuf, msgBuf.head, msgBuf.msg);
        }
    }

    private fetchSession(uid: number, sid: string, sessionId: number, version: number): Promise<Session> {
        const fetching = this.sessionFetchingMap.get(uid);
        if (fetching && fetching.sid === sid && fetching.sessionId === sessionId && fetching.version === version) {
            return fetching.promise;
        }

        const request: SessionFetch = { sid, sessionId, version };
        this.sessionFetchingMap.set(uid, request);
        request.promise = this.loadSession(uid, request);
        return request.promise;
    }

    private async loadSession(uid: number, request: SessionFetch): Promise<Session> {
        const { sid, sessionId, version } = request;
        try {
            if (!this.app.rpcPool.getSocket(sid)) {
                return null;
            }
            const info = await this.app.sysRpc(sid).frontend.sessionRemote.getSession(uid, sessionId);
            // 旧查询不能修改或删除新查询的缓存。
            if (this.sessionFetchingMap.get(uid) !== request) {
                return null;
            }
            let session = this.getSession(uid);
            if (!info || info.sessionId !== sessionId || info.version !== version) {
                this.delSession(session);
                return null;
            }
            if (!session) {
                session = new Session(sid, sessionId);
                session.uid = uid;
                this.addSession(session);
            }
            session.syncSettings(info);
            return session;
        } catch (err: any) {
            this.app.logger(loggerLevel.error, err);
            return null;
        } finally {
            if (this.sessionFetchingMap.get(uid) === request) {
                this.sessionFetchingMap.delete(uid);
            }
        }
    }

    getSession(uid: number) {
        return this.sessionMap.get(uid);
    }

    delSession(session: Session) {
        if (!session) {
            return;
        }
        this.sessionMap.delete(session.uid);
        const set = this.sessionExpireMap.get(session.expireTime);
        if (set) {
            set.delete(session.uid);
        }
    }

    addSession(session: Session) {
        session.expireTime = this.expireTime;
        this.sessionMap.set(session.uid, session);
        let set = this.sessionExpireMap.get(session.expireTime);
        if (!set) {
            set = new Set();
            this.sessionExpireMap.set(session.expireTime, set);
        }
        set.add(session.uid);

        this.checkCacheTooMuch();
    }

    updateSession(session: Session) {
        if (session.expireTime === this.expireTime) {
            return;
        }

        const oldSet = this.sessionExpireMap.get(session.expireTime);
        if (oldSet) {
            oldSet.delete(session.uid);
        }

        session.expireTime = this.expireTime;
        let set = this.sessionExpireMap.get(session.expireTime);
        if (!set) {
            set = new Set();
            this.sessionExpireMap.set(session.expireTime, set);
        }
        set.add(session.uid);
    }

    /** 检测过期 */
    checkExpire() {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const expireTime = nowSeconds + this.expireSeconds;
        this.expireTime = Math.floor(expireTime / 5) * 5 + 5;

        for (const [time, set] of this.sessionExpireMap) {
            if (nowSeconds <= time) {
                break;
            }
            this.sessionExpireMap.delete(time);
            for (const uid of set) {
                this.sessionMap.delete(uid);
            }
        }
    }

    /** 检测缓存个数 */
    checkCacheTooMuch() {
        if (this.sessionMap.size < this.maxCacheCount + 200) {
            return;
        }

        let delCnt = 0;
        for (const [time, set] of this.sessionExpireMap) {
            for (const uid of set) {
                this.delSession(this.getSession(uid));
                delCnt++;
                if (delCnt >= 300) {
                    break;
                }
            }

            if (delCnt >= 300) {
                break;
            }
        }
        this.app.logger(loggerLevel.info, "backend sessionCacheDel:" + delCnt);
    }
}
