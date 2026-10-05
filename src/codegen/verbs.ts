/** 实体名推导动词表（deriveEntityFromMethodName）——方法名 → 实体类型（createOrder → Order）。
 *  v1.4.5：补 add/lock/unlock/reset（对齐 SDK MUTATION_PREFIXES 语义域），集中维护防漂移。 */
export const DERIVE_ENTITY_VERBS = [
  "create", "update", "delete", "remove", "insert", "save", "upsert",
  "add", "lock", "unlock", "reset",
];

/** 布尔操作成功类动词表（标量返回 → 操作成功 true）——delete/remove/change/toggle 等状态变更。
 *  v1.4.5：补 add/lock/unlock/reset（对齐 SDK MUTATION_PREFIXES 语义域）；
 *  并补 save/upsert（Oracle S1：boolean 返回的 saveX/upsertX 应默认 true 而非 false——二者已在
 *  DERIVE_ENTITY_VERBS，具操作成功语义；change/toggle/softdelete 不推导实体故仅在此表）。
 *  与 DERIVE_ENTITY_VERBS 分开（语义不同：实体推导 vs 操作成功）。 */
export const OP_SUCCESS_VERBS = [
  "delete", "remove", "change", "softdelete", "toggle", "update", "create",
  "add", "lock", "unlock", "reset", "save", "upsert",
];
