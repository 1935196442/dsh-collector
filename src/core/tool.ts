/**
 * 本地工具定义器：只产出 DSH `ctx.tools.register()` 需要的定义形状
 * （name/description/parameters JSON Schema/output/execute），并做参数校验。
 * 不依赖 @deepseek-ai/dsh-tools，避免插件跨包解析运行时依赖。
 */

export type ParamType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'

export interface ParamSpec {
  type: ParamType
  description?: string
  required?: boolean
  enum?: (string | number)[]
  items?: ParamSpec
  properties?: Record<string, ParamSpec>
  default?: unknown
}

export type ParameterMap = Record<string, ParamSpec>

export type RenderBlock = { type: 'text'; text: string }

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): RenderBlock[]
  }
  execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown>
}

function specToSchema(spec: ParamSpec): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: spec.type }
  if (spec.description) schema.description = spec.description
  if (spec.enum) schema.enum = spec.enum
  if (spec.default !== undefined) schema.default = spec.default
  if (spec.type === 'array') schema.items = spec.items ? specToSchema(spec.items) : {}
  if (spec.type === 'object') {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, child] of Object.entries(spec.properties ?? {})) {
      properties[key] = specToSchema(child)
      if (child.required) required.push(key)
    }
    schema.properties = properties
    schema.required = required
    schema.additionalProperties = false
  }
  return schema
}

function validateValue(value: unknown, spec: ParamSpec, path: string, errors: string[]): void {
  if (value === undefined || value === null) {
    if (spec.required) errors.push(`${path || 'arguments'} 是必填参数`)
    return
  }
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') errors.push(`${path} 需要字符串`)
      else if (spec.enum && !spec.enum.includes(value)) errors.push(`${path} 必须是 ${spec.enum.join(' / ')}`)
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path} 需要数字`)
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) errors.push(`${path} 需要整数`)
      break
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path} 需要布尔值`)
      break
    case 'array':
      if (!Array.isArray(value)) errors.push(`${path} 需要数组`)
      else if (spec.items) value.forEach((item, index) => validateValue(item, spec.items as ParamSpec, `${path}[${index}]`, errors))
      break
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) errors.push(`${path} 需要对象`)
      break
  }
}

export function defineTool(options: {
  name: string
  description: string
  parameters: ParameterMap
  outputSchema?: Record<string, unknown>
  execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<unknown>
}): ToolDefinition {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, spec] of Object.entries(options.parameters)) {
    properties[key] = specToSchema(spec)
    if (spec.required) required.push(key)
  }

  return {
    name: options.name,
    description: options.description,
    parameters: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    output: {
      schema: options.outputSchema ?? { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, context) {
      const errors: string[] = []
      for (const [key, spec] of Object.entries(options.parameters)) {
        validateValue(args[key], spec, key, errors)
      }
      for (const key of Object.keys(args)) {
        if (!(key in options.parameters)) errors.push(`不支持的参数：${key}`)
      }
      if (errors.length > 0) throw new Error(`参数无效：${errors.join('；')}`)
      return await options.execute(args, context)
    },
  }
}
