import {beforeEach, describe, expect, it, vi} from "vitest";
const mocks=vi.hoisted(()=>({effect:null as null|(()=>void|(()=>void)),userId:"alice",fetch:vi.fn(),toast:vi.fn(),data:new Map<string,string>()}));
vi.mock("react",()=>({useEffect:(fn:()=>void)=>{mocks.effect=fn;}}));
vi.mock("@prismshadow/penguin-ui",()=>({toastInfo:mocks.toast}));
vi.mock("../src/state/auth",()=>({useAuth:()=>({user:{userId:mocks.userId}})}));
vi.mock("../src/api/client",()=>({apiFetch:mocks.fetch,ApiError:class ApiError extends Error {code="invalid_cursor";}}));
import {useCapabilityEvents} from "../src/features/capability/use-capability-events";
import {ApiError} from "../src/api/client";
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
describe("capability offline catch-up",()=>{
 beforeEach(()=>{mocks.fetch.mockReset();mocks.toast.mockReset();mocks.data.clear();mocks.userId="alice";vi.stubGlobal("window",{localStorage:{getItem:(k:string)=>mocks.data.get(k)??null,setItem:(k:string,v:string)=>mocks.data.set(k,v)}});});
 it("paginates and isolates each account cursor",async()=>{
   mocks.data.set("qa-capability-cursor:bob:p","bob-secret");
   mocks.fetch.mockResolvedValueOnce({events:Array.from({length:50},(_,i)=>({eventId:`e${i}`,summary:`s${i}`}))}).mockResolvedValueOnce({events:[{eventId:"e50",summary:"last"}]});
   useCapabilityEvents("p");mocks.effect?.();await settle();
   expect(mocks.fetch).toHaveBeenCalledTimes(2);expect(mocks.fetch.mock.calls[0]?.[0]).toContain("/api/projects/p/agents/qa/capability-events?");expect(mocks.fetch.mock.calls[0]?.[0]).not.toContain("bob-secret");expect(mocks.fetch.mock.calls[1]?.[0]).toContain("since=e49");
   expect(mocks.toast).toHaveBeenCalledTimes(51);expect(mocks.data.get("qa-capability-cursor:alice:p")).toBe("e50");expect(mocks.data.get("qa-capability-cursor:bob:p")).toBe("bob-secret");
 });
 it("resets a removed cursor once and stops after unmount",async()=>{
   mocks.data.set("qa-capability-cursor:alice:p","deleted");mocks.fetch.mockRejectedValueOnce(new ApiError(400,"invalid_cursor","gone")).mockResolvedValueOnce({events:[]});
   useCapabilityEvents("p");mocks.effect?.();await settle();expect(mocks.fetch).toHaveBeenCalledTimes(2);expect(mocks.fetch.mock.calls[1]?.[0]).not.toContain("since=");
   mocks.fetch.mockReset();mocks.fetch.mockResolvedValue({events:[{eventId:"late",summary:"late"}]});useCapabilityEvents("p");const cleanup=mocks.effect?.();if(typeof cleanup==="function")cleanup();await settle();expect(mocks.toast).not.toHaveBeenCalled();
 });
});
