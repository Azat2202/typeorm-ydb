import type { QueryStats } from "@ydbjs/api/query"
import { TypeORMError } from "../../error/TypeORMError"
import type { YdbDriver } from "./YdbDriver"
import { toYdbValue } from "./YdbParameters"
import type { YdbSession } from "./YdbSession"
import { decodeYdbValue, encodeYdbParameter } from "./YdbValueCodec"

/**
 * Executes exactly once and consumes the complete result stream before succeeding.
 *
 * @param driver
 * @param session
 * @param query
 * @param parameters
 * @param txId
 */
export async function executeYdbQuery(
    driver: YdbDriver,
    session: YdbSession,
    query: string,
    parameters: any[],
    txId?: string,
): Promise<{ resultSets: any[][]; stats?: QueryStats }> {
    const text = query.replaceAll(
        /\$p(\d+)(?![0-9A-Za-z_])/g,
        (full, index: string) =>
            parameters[Number(index)] == null ? "NULL" : full,
    )
    const encoded: Record<string, any> = {}
    parameters.forEach((input, index) => {
        if (input == null) return
        const value = toYdbValue(input, driver.ydbValueModules)
        const type = value.type.encode()
        encoded[`$p${index}`] = {
            type,
            value: encodeYdbParameter(value.encode(), type, driver.ydbValueApi),
        }
    })
    return session.run(async (signal) => {
        const resultSets: any[][] = []
        const columns = new Map<number, any[]>()
        let stats: QueryStats | undefined
        const stream = session.client.executeQuery(
            {
                sessionId: session.id,
                execMode: driver.ydbQuery.ExecMode.EXECUTE,
                query: {
                    case: "queryContent",
                    value: { syntax: driver.ydbQuery.Syntax.YQL_V1, text },
                },
                parameters: encoded,
                statsMode: driver.ydbStatsMode.BASIC,
                ...(txId && {
                    txControl: {
                        txSelector: { case: "txId", value: txId },
                        commitTx: false,
                    },
                }),
            },
            { signal },
        )
        for await (const part of stream) {
            signal.throwIfAborted()
            driver.checkStatus(part)
            if (part.execStats) stats = part.execStats
            if (!part.resultSet) continue
            if (part.resultSet.truncated)
                throw new TypeORMError("YDB: query result was truncated")
            const index = Number(part.resultSetIndex)
            if (part.resultSet.columns.length)
                columns.set(index, part.resultSet.columns)
            while (resultSets.length <= index) resultSets.push([])
            const schema = columns.get(index)
            if (!schema)
                throw new TypeORMError("YDB: missing result column types")
            for (const row of part.resultSet.rows) {
                resultSets[index].push(
                    Object.fromEntries(
                        schema.map((column, position) => [
                            column.name,
                            decodeYdbValue(
                                row.items[position],
                                column.type,
                                driver.ydbValueApi,
                                driver.ydbValueModules,
                            ),
                        ]),
                    ),
                )
            }
        }
        signal.throwIfAborted()
        return { resultSets, stats }
    })
}
