import "reflect-metadata"
import { expect } from "chai"
import type { DataSource } from "../../../../src/data-source/DataSource"
import { withYdbRetry } from "../../../../src/driver/ydb/YdbTransactionRetry"
import type { YdbDriver } from "../../../../src/driver/ydb/YdbDriver"
import { QueryFailedError } from "../../../../src/error/QueryFailedError"
import { TransactionAlreadyStartedError } from "../../../../src/error/TransactionAlreadyStartedError"
import { TransactionNotStartedError } from "../../../../src/error/TransactionNotStartedError"
import {
    closeTestingConnections,
    createTestingConnections,
} from "../../../utils/test-utils"
import { YdbSpecialTypes } from "./entity/YdbSpecialTypes"

describe("driver > ydb > transactions", () => {
    let sources: DataSource[]
    before(async () => {
        sources = await createTestingConnections({
            enabledDrivers: ["ydb"],
            entities: [YdbSpecialTypes],
        })
        for (const source of sources) {
            await source.query("DROP TABLE IF EXISTS `ydb_tx`")
            await source.query(
                "CREATE TABLE `ydb_tx` (id Int32, value Int32, PRIMARY KEY(id))",
            )
            await source.query("DROP TABLE IF EXISTS `ydb_special_types`")
            await source.query(
                "CREATE TABLE `ydb_special_types` (id Int32, decimal Decimal(35,9), interval Interval, interval64 Interval64, date32 Date32, datetime64 Datetime64, timestamp64 Timestamp64, PRIMARY KEY(id))",
            )
        }
    })
    beforeEach(async () => {
        for (const source of sources) {
            await source.query("DELETE FROM `ydb_tx`")
            await source.query("UPSERT INTO `ydb_tx` (id, value) VALUES (1, 0)")
            await source.query("DELETE FROM `ydb_special_types`")
        }
    })
    after(async () => {
        for (const source of sources ?? []) {
            await source.query("DROP TABLE IF EXISTS `ydb_tx`")
            await source.query("DROP TABLE IF EXISTS `ydb_special_types`")
        }
        await closeTestingConnections(sources)
    })

    it("commits and reads its writes using the transactional manager", async () => {
        for (const source of sources) {
            const result = await source.transaction(async (manager) => {
                await manager.query(
                    "UPDATE `ydb_tx` SET value = 5 WHERE id = 1",
                )
                expect(
                    await manager.query(
                        "SELECT value FROM `ydb_tx` WHERE id = 1",
                    ),
                ).to.deep.equal([{ value: 5 }])
                expect(
                    await source.query(
                        "SELECT value FROM `ydb_tx` WHERE id = 1",
                    ),
                ).to.deep.equal([{ value: 0 }])
                return 42
            })
            expect(result).to.equal(42)
            expect(
                await source.query("SELECT value FROM `ydb_tx` WHERE id = 1"),
            ).to.deep.equal([{ value: 5 }])
        }
    })

    it("rolls back all writes on a callback error", async () => {
        for (const source of sources) {
            const error = new Error("application error")
            await expect(
                source.manager.transaction(async (manager) => {
                    await manager.query(
                        "UPDATE `ydb_tx` SET value = 5 WHERE id = 1",
                    )
                    await manager.query(
                        "INSERT INTO `ydb_tx` (id,value) VALUES (2,6)",
                    )
                    throw error
                }),
            ).to.be.rejectedWith("application error")
            expect(
                await source.query("SELECT id, value FROM `ydb_tx`"),
            ).to.deep.equal([{ id: 1, value: 0 }])
        }
    })

    it("propagates conflicts without replaying the transaction", async () => {
        for (const source of sources) {
            let attempts = 0
            let caught: any
            try {
                await source.transaction(async (manager) => {
                    attempts++
                    await manager.query(
                        "SELECT value FROM `ydb_tx` WHERE id = 1",
                    )
                    await source.transaction(async (other) => {
                        await other.query(
                            "UPDATE `ydb_tx` SET value = 10 WHERE id = 1",
                        )
                    })
                    await manager.query(
                        "UPDATE `ydb_tx` SET value = 20 WHERE id = 1",
                    )
                })
            } catch (error) {
                caught = error
            }
            expect(caught).to.have.property(
                "code",
                (source.driver as YdbDriver).ydbStatus.ABORTED,
            )
            expect(attempts).to.equal(1)
            expect(
                await source.query("SELECT value FROM `ydb_tx` WHERE id = 1"),
            ).to.deep.equal([{ value: 10 }])
        }
    })

    it("explicit helper replays the entire block with a fresh runner", async () => {
        for (const source of sources) {
            let attempts = 0
            const runners = new Set()
            const result = await withYdbRetry(
                source,
                async (manager) => {
                    attempts++
                    runners.add(manager.queryRunner)
                    await manager.query(
                        "SELECT value FROM `ydb_tx` WHERE id = 1",
                    )
                    if (attempts === 1)
                        await source.query(
                            "UPDATE `ydb_tx` SET value = 10 WHERE id = 1",
                        )
                    await manager.query(
                        "UPDATE `ydb_tx` SET value = 20 WHERE id = 1",
                    )
                    return "done"
                },
                { backoffMs: 0 },
            )
            expect(result).to.equal("done")
            expect(attempts).to.equal(2)
            expect(runners.size).to.equal(2)
        }
    })

    it("supports serializable isolation and rejects unsupported levels", async () => {
        for (const source of sources) {
            await source.transaction("SERIALIZABLE", async (manager) => {
                await manager.query(
                    "UPDATE `ydb_tx` SET value = value + 1 WHERE id = 1",
                )
            })
            await expect(
                source.transaction("READ COMMITTED", async () => {}),
            ).to.be.rejectedWith("not supported")
        }
    })

    it("supports repeatable read when enabled in the YDB cluster", async function () {
        for (const source of sources) {
            try {
                await source.transaction("REPEATABLE READ", async (manager) => {
                    await manager.query(
                        "UPDATE `ydb_tx` SET value = value + 1 WHERE id = 1",
                    )
                })
            } catch (error) {
                if (
                    error.message.includes(
                        "Writes aren't supported for Snapshot Isolation",
                    )
                )
                    this.skip()
                throw error
            }
        }
    })

    it("handles manual lifecycle, parallel queries, and runner reuse", async () => {
        for (const source of sources) {
            const runner = source.createQueryRunner()
            try {
                await expect(runner.commitTransaction()).to.be.rejectedWith(
                    TransactionNotStartedError,
                )
                await runner.startTransaction()
                await expect(runner.startTransaction()).to.be.rejectedWith(
                    TransactionAlreadyStartedError,
                )
                await Promise.all([
                    runner.query("UPDATE `ydb_tx` SET value = 1 WHERE id = 1"),
                    runner.query("UPDATE `ydb_tx` SET value = 2 WHERE id = 1"),
                ])
                await runner.rollbackTransaction()
                await runner.startTransaction()
                await runner.query("UPDATE `ydb_tx` SET value = 3 WHERE id = 1")
                await runner.commitTransaction()
                expect(runner.isTransactionActive).to.equal(false)
                await runner.startTransaction()
                await runner.query("UPDATE `ydb_tx` SET value = 4 WHERE id = 1")
            } finally {
                await runner.release()
            }
            await runner.release()
            await expect(runner.query("SELECT 1")).to.be.rejected
            expect(
                await source.query("SELECT value FROM `ydb_tx` WHERE id = 1"),
            ).to.deep.equal([{ value: 3 }])
        }
    })

    it("does not continue a failed transaction or silently fall back to implicit mode", async () => {
        for (const source of sources) {
            const runner = source.createQueryRunner()
            try {
                await runner.startTransaction()
                await expect(
                    runner.query("SELECT * FROM `ydb_missing_tx_table`"),
                ).to.be.rejectedWith(QueryFailedError)
                await expect(
                    runner.query("UPDATE `ydb_tx` SET value = 9 WHERE id = 1"),
                ).to.be.rejected
                await expect(runner.commitTransaction()).to.be.rejected
                await runner.rollbackTransaction()
                expect(
                    await runner.query(
                        "SELECT value FROM `ydb_tx` WHERE id = 1",
                    ),
                ).to.deep.equal([{ value: 0 }])
            } finally {
                await runner.release()
            }
        }
    })

    it("rejects DDL inside transactions", async () => {
        for (const source of sources) {
            await expect(
                source.transaction(async (manager) => {
                    await manager.query(
                        "CREATE TABLE `ydb_forbidden_tx_ddl` (id Int32, PRIMARY KEY(id))",
                    )
                }),
            ).to.be.rejected
        }
    })

    it("rolls back default repository save when an after-insert subscriber fails", async () => {
        for (const source of sources) {
            const subscriber = {
                afterInsert: () => {
                    throw new Error("after insert failed")
                },
            }
            source.subscribers.push(subscriber)
            try {
                await expect(
                    source.getRepository(YdbSpecialTypes).save([
                        { id: 1, decimal: "1" },
                        { id: 2, decimal: "2" },
                    ]),
                ).to.be.rejectedWith("after insert failed")
            } finally {
                source.subscribers.splice(
                    source.subscribers.indexOf(subscriber),
                    1,
                )
            }
            expect(
                await source.getRepository(YdbSpecialTypes).count(),
            ).to.equal(0)
        }
    })

    it("uses typed Decimal defaults and rejects excess scale without rounding", async () => {
        for (const source of sources) {
            const repo = source.getRepository(YdbSpecialTypes)
            await repo.save({ id: 1 })
            expect((await repo.findOneByOrFail({ id: 1 })).decimal).to.equal(
                "1.250000000",
            )
            await expect(
                repo.save({ id: 2, decimal: "1.1234567890" }),
            ).to.be.rejectedWith("scale")
            expect(await repo.count()).to.equal(1)
        }
    })

    it("decodes expression and container results using server types", async () => {
        for (const source of sources) {
            const sql =
                'SELECT Decimal("1.25",5,2) AS d, AsList(Decimal("-1.25",5,2), Decimal("2.00",5,2)) AS ds, Interval("P1D") AS i, Timestamp64("1969-12-31T23:59:59.999999Z") AS ts'
            const expected = [
                {
                    d: "1.25",
                    ds: ["-1.25", "2.00"],
                    i: "86400000000",
                    ts: "1969-12-31T23:59:59.999999Z",
                },
            ]
            expect(await source.query(sql)).to.deep.equal(expected)
            await source.transaction(async (manager) => {
                expect(await manager.query(sql)).to.deep.equal(expected)
            })
            const primitive = (source.driver as YdbDriver).ydbValueModules
                .primitive
            expect(
                await source.query("SELECT $p0 AS i", [
                    new primitive.Interval(4294967296),
                ]),
            ).to.deep.equal([{ i: "4294967296" }])
        }
    })

    it("round trips special types inside and outside explicit transactions", async () => {
        for (const source of sources) {
            for (const transactional of [false, true]) {
                const check = async (manager: typeof source.manager) => {
                    const repo = manager.getRepository(YdbSpecialTypes)
                    const row = repo.create({
                        id: 1,
                        decimal: "-12345678901234567890123456.123456789",
                        interval: "-900719925474099",
                        interval64: "9007199254740993",
                        date32: "1960-01-02",
                        datetime64: "1960-01-02T03:04:05Z",
                        timestamp64: "1969-12-31T23:59:59.999999Z",
                    })
                    await repo.save(row, { transaction: false })
                    expect(await repo.findOneByOrFail({ id: 1 })).to.deep.equal(
                        row,
                    )
                    expect(
                        await repo.findOneByOrFail({ decimal: row.decimal! }),
                    ).to.deep.equal(row)
                    row.timestamp64 = "+100000-01-02T03:04:05.123456Z"
                    row.date32 = "-000001-01-02"
                    await repo.save(row, { transaction: false })
                    expect(await repo.findOneByOrFail({ id: 1 })).to.deep.equal(
                        row,
                    )
                    await repo.update(1, {
                        decimal: null,
                        interval: null,
                        interval64: null,
                        date32: null,
                        datetime64: null,
                        timestamp64: null,
                    })
                    expect(
                        (await repo.findOneByOrFail({ id: 1 })).decimal,
                    ).to.equal(null)
                }
                if (transactional) await source.transaction(check)
                else await check(source.manager)
                await source.query("DELETE FROM `ydb_special_types`")
            }
        }
    })
})
