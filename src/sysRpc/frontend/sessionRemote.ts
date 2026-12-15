import { Session } from "../../components/session";
import Application from "../../application";

declare global {
    interface MyDogSysRpc {
        frontend: {
            sessionRemote: SessionRemote;
        };
    }
}

export default class SessionRemote {
    app: Application;
    constructor(app: Application) {
        this.app = app;
    }

    async getSession(uid: number, sessionId?: number) {
        const session = this.app.getSession(uid) as Session;
        if (!session || (sessionId !== undefined && session.sessionId !== sessionId)) {
            return null;
        }
        return session.getSettings();
    }
}
