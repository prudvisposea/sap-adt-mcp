interface AdtConfig {
    url: string;
    username: string;
    password: string;
    client: string;
    language?: string;
}
interface LockResult {
    lockHandle: string;
    corrNr?: string;
    isLocal: boolean;
}
/**
 * SAP ADT REST API Client
 * Handles session management, CSRF tokens, cookie persistence, and object locking.
 */
export declare class AdtClient {
    private config;
    private csrfToken;
    private cookies;
    private agent;
    constructor(config: AdtConfig);
    private parseCookies;
    private getCookieHeader;
    private getAuthHeader;
    private baseHeaders;
    private request;
    fetchCsrfToken(): Promise<string>;
    private ensureCsrf;
    lock(objectPath: string): Promise<LockResult>;
    unlock(objectPath: string): Promise<void>;
    readSource(programName: string): Promise<string>;
    writeSource(programName: string, source: string): Promise<string>;
    activate(objectUri: string, objectName: string): Promise<string>;
    activateProgram(programName: string): Promise<string>;
    createProgram(programName: string, description: string, packageName: string): Promise<string>;
    searchObject(query: string, maxResults?: number): Promise<string>;
    listPackage(packageName: string): Promise<string>;
    testConnection(): Promise<string>;
}
export {};
//# sourceMappingURL=adt-client.d.ts.map