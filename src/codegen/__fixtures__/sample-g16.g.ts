// 模拟 G16 场景消费端 ts-client.g.ts 产物（v1.4.5 handler-kind 权威化测试用）
// Query 根含 *_Execute（SDK 前缀启发式误判对象，服务端 Query 根稳定事实）
// Mutation 根含布尔操作类（addBuddy/lockX——启发式会误判为 query 的写操作）
import type { ChainablePromise } from "@tkwf/tsclient";

export const Query = {
  removeBuddy_Execute: { field: "removeBuddy_Execute", type: "query" },
  createTask_Execute: { field: "createTask_Execute", type: "query" },
  isThereMutation: { field: "isThereMutation", type: "query" },
} as const;

export const Mutation = {
  addBuddy: { field: "addBuddy", type: "mutation" },
  lockX: { field: "lockX", type: "mutation" },
  loginByPassword: { field: "loginByPassword", type: "mutation" },
} as const;

// ── Service 接口 ──

export interface BuddyService {
  removeBuddy_Execute(args?: RemoveBuddy_ExecuteArgs): ChainablePromise<boolean>;
  addBuddy(args?: AddBuddyArgs): ChainablePromise<boolean>;
  lockX(): ChainablePromise<boolean>;
}

export interface TaskService {
  createTask_Execute(args?: CreateTask_ExecuteArgs): ChainablePromise<TaskDto>;
  isThereMutation(): ChainablePromise<boolean>;
}

export interface AuthService {
  loginByPassword(args?: LoginByPasswordArgs): ChainablePromise<LoginPayload>;
}

export interface HelperService {
  helperMethod(args?: HelperArgs): ChainablePromise<boolean>;
}

// ── Args 接口 ──

export interface RemoveBuddy_ExecuteArgs {
  request?: RemoveBuddyReqDtoInput;
}

export interface RemoveBuddyReqDtoInput {
  buddyId: string;
}

export interface CreateTask_ExecuteArgs {
  request?: CreateTaskReqDtoInput;
}

export interface CreateTaskReqDtoInput {
  title: string;
}

export interface AddBuddyArgs {
  buddyId: string;
}

export interface LoginByPasswordArgs {
  input: LoginByPasswordInput;
}

export interface LoginByPasswordInput {
  userName: string;
  password: string;
}

export interface HelperArgs {
  flag?: boolean;
}

// ── DTO 接口 ──

export interface TaskDto {
  id: string;
  title: string;
}

export interface LoginPayload {
  token: string;
}
