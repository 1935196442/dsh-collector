/**
 * 配置数值上下限：宿主侧 schema（src/index.ts）与配置归一化（src/core/settings.ts）
 * 共用的唯一出处。
 *
 * 为什么要抽成单点：早先同一个边界（例如响应体上限 1 MiB / 512 MiB）同时写在
 * schema 和归一化两处，改一处忘另一处就会出现「schema 放开、归一化还在钳」或反过来
 * 的口径漂移。这里只放纯常量，不引入任何运行时依赖（不 import cordis / schemastery），
 * 保证宿主侧与 core 侧都能直接 import。
 */

/** 来源预期采集间隔（分钟）：0 或负数会让缺口判断除零 / 误判，上限取一天（1440 分钟）。 */
export const EXPECTED_INTERVAL_MINUTES_MIN = 1
export const EXPECTED_INTERVAL_MINUTES_MAX = 1440

/** 来源最小请求间隔（毫秒）：负数等于不限流，上限取一小时（3_600_000 毫秒）。 */
export const MIN_INTERVAL_MS_MIN = 0
export const MIN_INTERVAL_MS_MAX = 3_600_000

/** 单响应体字节上限：下限 1 MiB（0 字节会把所有响应截断为空），上限 512 MiB。 */
export const MAX_BODY_BYTES_MIN = 1024 * 1024
export const MAX_BODY_BYTES_MAX = 512 * 1024 * 1024

/** 归档保留天数：下限 1 天，上限 10 年（3650 天）。 */
export const RETENTION_DAYS_MIN = 1
export const RETENTION_DAYS_MAX = 3650

/**
 * 执行记录保留天数：与归档保留期同口径（纯运维记录，删掉不影响事实），
 * 上下限直接复用 RETENTION_DAYS_MIN/MAX，避免两套天数边界漂移。默认 30 天。
 */
export const EXEC_RETENTION_DAYS_DEFAULT = 30

/** 磁盘告警阈值（字节）：下限 0（0 表示不告警），上限给 10 TiB 防配飞。默认 2 GiB。 */
export const DATA_SIZE_WARN_BYTES_MIN = 0
export const DATA_SIZE_WARN_BYTES_MAX = 10 * 1024 * 1024 * 1024 * 1024
export const DATA_SIZE_WARN_BYTES_DEFAULT = 2 * 1024 * 1024 * 1024
