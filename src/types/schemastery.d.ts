/**
 * schemastery 由 DSH 运行时提供；本仓库只用到 z.object/array/string/number/boolean
 * 与 .volatile() 这几项，声明到这里即可，不复制上游类型。
 */
declare module '@deepseek-ai/schemastery' {
  interface SchemaLike {
    default(value: unknown): SchemaLike
    required(value?: boolean): SchemaLike
    volatile(): SchemaLike
    description(text: string): SchemaLike
    step(value: number): SchemaLike
    min(value: number): SchemaLike
    max(value: number): SchemaLike
  }
  interface Schemastery {
    boolean(): SchemaLike
    number(): SchemaLike
    string(): SchemaLike
    array(inner: SchemaLike): SchemaLike
    object(shape: Record<string, SchemaLike>): SchemaLike
  }
  const z: Schemastery
  export default z
}
