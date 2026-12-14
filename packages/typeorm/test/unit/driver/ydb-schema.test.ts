import { expect } from "chai"
import sinon from "sinon"
import { DataSource } from "../../../src/data-source/DataSource"
import { EntitySchema } from "../../../src/entity-schema/EntitySchema"
import type { YdbDriver } from "../../../src/driver/ydb/YdbDriver"
import { YdbSchemaReader } from "../../../src/driver/ydb/YdbSchemaReader"
import {
    quoteYdbString,
    ydbDefaultKey,
    ydbDefaultValue,
} from "../../../src/driver/ydb/YdbSchemaUtils"
import { Table } from "../../../src/schema-builder/table/Table"
import { TableColumn } from "../../../src/schema-builder/table/TableColumn"
import { TableIndex } from "../../../src/schema-builder/table/TableIndex"

const makeSource = () =>
    new DataSource({
        type: "ydb",
        connectionString: "grpc://localhost:2136/local",
    })

describe("YDB schema literal normalization", () => {
    it("parses literal escapes without evaluating SQL", () => {
        const text = "Привет 'quotes' \"double\" \\q\n\0\t"
        expect(ydbDefaultValue(quoteYdbString(text) + "u")).to.equal(text)
        expect(ydbDefaultValue("'a\\'b'")).to.equal("a'b")
        expect(ydbDefaultValue('"\\x00\\xff"')).to.equal("\0\xff")
        for (const sql of [
            "CurrentUtcTimestamp()",
            "1 + 1",
            "'a' || 'b'",
            "'a'; DROP TABLE x; 'b'",
            '"\\q"',
            'Utf8("a",1,2)',
            'Decimal("1",2,3) + 1',
        ])
            expect(() => ydbDefaultValue(sql)).to.throw()
    })

    it("compares values rather than SQL spelling and formatting", () => {
        const key = (sql: string, type: string, scale?: number) =>
            ydbDefaultKey(sql, { type, scale })
        expect(key("Int64('42')", "Int64")).to.equal(key("42l", "Int64"))
        expect(key("Decimal('1.250',10,3)", "Decimal", 3)).to.equal(
            key('Decimal("1.25",10,3)', "Decimal", 3),
        )
        expect(key("Float('0.1')", "Float")).to.equal(
            key("Float('0.10000000149011612')", "Float"),
        )
        expect(
            key('JsonDocument("{\\"b\\":2,\\"a\\":1}")', "JsonDocument"),
        ).to.equal(key('JsonDocument("{\\"a\\":1,\\"b\\":2}")', "JsonDocument"))
        expect(key('Timestamp("2020-01-01T00:00:00Z")', "Timestamp")).to.equal(
            key('Timestamp("2020-01-01T00:00:00.000Z")', "Timestamp"),
        )
        expect(key("CAST(4294967296l AS Interval)", "Interval")).to.equal(
            key("4294967296l", "Interval"),
        )
    })
})

describe("YDB schema RPCs", () => {
    let driver: YdbDriver
    let reader: YdbSchemaReader
    let scheme: any
    let table: any
    let createClient: sinon.SinonStub
    let operation: (schema: any, value: any) => any
    beforeEach(() => {
        driver = makeSource().driver as YdbDriver
        driver.database = "/local"
        operation = (schema, value) => ({
            operation: {
                ready: true,
                status: driver.ydbStatus.SUCCESS,
                issues: [],
                ...(schema && {
                    result: {
                        typeUrl: `type.googleapis.com/${schema.typeName}`,
                        value: driver.ydbProtobuf.toBinary(
                            schema,
                            driver.ydbProtobuf.create(schema, value),
                        ),
                    },
                }),
            },
        })
        scheme = {
            describePath: sinon.stub().resolves(
                operation(driver.ydbScheme.DescribePathResultSchema, {
                    self: {
                        name: "t",
                        type: driver.ydbScheme.Entry_Type.TABLE,
                    },
                }),
            ),
            listDirectory: sinon.stub().resolves(
                operation(driver.ydbScheme.ListDirectoryResultSchema, {
                    children: [
                        {
                            name: "t",
                            type: driver.ydbScheme.Entry_Type.TABLE,
                        },
                    ],
                }),
            ),
        }
        table = {
            createSession: sinon.stub().resolves(
                operation(driver.ydbTable.CreateSessionResultSchema, {
                    sessionId: "ydb://session?node_id=7&id=test",
                }),
            ),
            describeTable: sinon.stub().resolves(
                operation(driver.ydbTable.DescribeTableResultSchema, {
                    columns: [
                        {
                            name: "id",
                            type: {
                                type: {
                                    case: "typeId",
                                    value: driver.ydbValueApi
                                        .Type_PrimitiveTypeId.INT32,
                                },
                            },
                            notNull: true,
                        },
                    ],
                    primaryKey: ["id"],
                }),
            ),
            deleteSession: sinon
                .stub()
                .resolves(operation(undefined, undefined)),
        }
        createClient = sinon
            .stub()
            .callsFake((definition) =>
                definition === driver.ydbScheme.SchemeServiceDefinition
                    ? scheme
                    : table,
            )
        driver.ydb = { createClient } as any
        reader = new YdbSchemaReader(driver)
    })
    afterEach(() => sinon.restore())

    it("uses a separate pinned Table Service session and closes it", async () => {
        const tables = await reader.tables(["t", "/local/t"])
        expect(tables).to.have.length(1)
        expect(tables[0].primaryColumns[0].name).to.equal("id")
        expect(createClient.lastCall.args[1]).to.equal(7n)
        expect(table.describeTable.firstCall.args[0].sessionId).to.equal(
            "ydb://session?node_id=7&id=test",
        )
        expect(table.deleteSession.calledOnce).to.equal(true)
        expect(scheme.describePath.calledOnce).to.equal(true)
    })

    it("closes the session on describe failure without retrying", async () => {
        table.describeTable.resolves({
            operation: {
                ready: true,
                status: driver.ydbStatus.UNAVAILABLE,
                issues: [],
            },
        })
        await expect(reader.tables(["t"])).to.be.rejected
        expect(table.describeTable.calledOnce).to.equal(true)
        expect(table.deleteSession.calledOnce).to.equal(true)
    })

    it("treats only confirmed missing paths as absent", async () => {
        scheme.describePath.resolves({
            operation: {
                ready: true,
                status: driver.ydbStatus.SCHEME_ERROR,
                issues: [{ message: "Path does not exist", issues: [] }],
            },
        })
        expect(await reader.entry("missing")).to.equal(undefined)
        for (const status of [
            driver.ydbStatus.UNAUTHORIZED,
            driver.ydbStatus.UNAVAILABLE,
            driver.ydbStatus.SCHEME_ERROR,
        ]) {
            scheme.describePath.resolves({
                operation: {
                    ready: true,
                    status,
                    issues: [{ message: "Other failure", issues: [] }],
                },
            })
            await expect(reader.entry("t")).to.be.rejected
        }
        scheme.describePath.rejects(new Error("transport failure"))
        await expect(reader.entry("t")).to.be.rejectedWith("transport failure")
    })

    it("rejects unfinished operations and malformed result envelopes", async () => {
        scheme.describePath.resolves({ operation: { ready: false } })
        await expect(reader.entry("t")).to.be.rejectedWith(
            "did not complete synchronously",
        )
        scheme.describePath.resolves({
            operation: {
                ready: true,
                status: driver.ydbStatus.SUCCESS,
                issues: [],
            },
        })
        await expect(reader.entry("t")).to.be.rejectedWith(
            "unexpected schema result",
        )
    })

    it("walks directories but never descends into tables or index implementations", async () => {
        scheme.listDirectory.callsFake(async ({ path }: { path: string }) =>
            operation(driver.ydbScheme.ListDirectoryResultSchema, {
                children:
                    path === "/local"
                        ? [
                              {
                                  name: "dir",
                                  type: driver.ydbScheme.Entry_Type.DIRECTORY,
                              },
                              {
                                  name: "t",
                                  type: driver.ydbScheme.Entry_Type.TABLE,
                              },
                              {
                                  name: ".sys",
                                  type: driver.ydbScheme.Entry_Type.DIRECTORY,
                              },
                          ]
                        : [
                              {
                                  name: "v",
                                  type: driver.ydbScheme.Entry_Type.VIEW,
                              },
                          ],
            }),
        )
        expect(await reader.entries()).to.deep.equal([
            { name: "dir/v", type: driver.ydbScheme.Entry_Type.VIEW },
            { name: "t", type: driver.ydbScheme.Entry_Type.TABLE },
        ])
        expect(scheme.listDirectory.callCount).to.equal(2)
    })
})

describe("YDB schema SQL memory and preflight", () => {
    afterEach(() => sinon.restore())

    it("records DDL and maintains the cache without executing queries", async () => {
        const source = makeSource()
        const driver = source.driver as YdbDriver
        driver.database = "/local"
        const runner = source.createQueryRunner()
        const query = sinon
            .stub(runner, "query")
            .rejects(new Error("must not execute"))
        runner.enableSqlMemory()
        try {
            const table = new Table({
                name: "memory",
                columns: [
                    {
                        name: "id",
                        type: "Int64",
                        isPrimary: true,
                        isGenerated: true,
                        generationStrategy: "increment",
                    },
                    { name: "value", type: "Utf8", isNullable: true },
                ],
                indices: [
                    {
                        name: "unique_value",
                        columnNames: ["value"],
                        isUnique: true,
                    },
                ],
            })
            await runner.createTable(table, true, false, false)
            await runner.addColumn(
                "memory",
                new TableColumn({
                    name: "extra",
                    type: "Utf8",
                    isNullable: true,
                }),
            )
            await runner.createIndex(
                "memory",
                new TableIndex({ columnNames: ["extra"] }),
            )
            await runner.dropColumn("memory", "extra")
            await runner.renameTable("memory", "renamed")
            await runner.dropTable("renamed")
            const sql = runner
                .getMemorySql()
                .upQueries.map((query) => query.query)
            expect(sql[0])
                .to.include("BigSerial NOT NULL")
                .and.include("GLOBAL UNIQUE SYNC")
            expect(sql.some((sql) => sql.includes("DROP INDEX"))).to.equal(true)
            expect(sql[sql.length - 1]).to.equal("DROP TABLE `renamed`")
            expect(query.called).to.equal(false)
        } finally {
            runner.disableSqlMemory()
            await runner.release()
        }
    })

    it("distinguishes implicit date behavior from explicit dynamic defaults", async () => {
        for (const explicit of [false, true]) {
            const schema = new EntitySchema({
                name: "Dates",
                columns: {
                    id: { type: "Int32", primary: true },
                    created: {
                        type: "Timestamp",
                        createDate: true,
                        ...(explicit && {
                            default: () => "CurrentUtcTimestamp()",
                        }),
                    },
                    updated: { type: "Timestamp", updateDate: true },
                },
            })
            const source = new DataSource({
                type: "ydb",
                connectionString: "grpc://localhost:2136/local",
                entities: [schema],
            })
            await (source as any).buildMetadatas()
            const driver = source.driver as YdbDriver
            driver.database = "/local"
            if (explicit)
                expect(() => driver.validateSchemaSync([], [])).to.throw(
                    "DEFAULT must be a literal",
                )
            else {
                expect(() => driver.validateSchemaSync([], [])).not.to.throw()
                const table = Table.create(source.entityMetadatas[0], driver)
                expect(table.columns[1].default).to.equal(undefined)
                expect(table.columns[2].onUpdate).to.equal(undefined)
            }
        }
    })

    it("rejects unsupported constraints before recording or executing DDL", async () => {
        const source = makeSource()
        const driver = source.driver as YdbDriver
        driver.database = "/local"
        const runner = source.createQueryRunner()
        runner.enableSqlMemory()
        try {
            const base = {
                name: "constraints",
                columns: [{ name: "id", type: "Int32", isPrimary: true }],
            }
            await expect(
                runner.createTable(
                    new Table({ ...base, checks: [{ expression: "id > 0" }] }),
                ),
            ).to.be.rejectedWith("CHECK")
            await expect(
                runner.createTable(
                    new Table({
                        ...base,
                        foreignKeys: [
                            {
                                columnNames: ["id"],
                                referencedTableName: "another",
                                referencedColumnNames: ["id"],
                            },
                        ],
                    }),
                ),
            ).to.be.rejectedWith("FOREIGN KEY")
            expect(runner.getMemorySql().upQueries).to.deep.equal([])
        } finally {
            runner.disableSqlMemory()
            await runner.release()
        }
    })
})
