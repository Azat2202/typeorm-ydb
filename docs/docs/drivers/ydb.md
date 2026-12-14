# YDB

The YDB driver uses the native Query Service through `@ydbjs/core`,
`@ydbjs/api`, `@ydbjs/auth`, `@ydbjs/error`, and `@ydbjs/value`, plus
`@bufbuild/protobuf` (2.12+) for schema RPC result decoding.
It owns its session pool and value codecs; it does not use `@ydbjs/query`
transactions or their automatic retries.

```typescript
const dataSource = new DataSource({
    type: "ydb",
    connectionString: "grpc://localhost:2136/local",
    entities: [Account],
    synchronize: false,
    isolationLevel: "SERIALIZABLE",
    poolOptions: { maxSize: 20, acquireTimeout: 10000 },
})
```

Schema synchronization is supported for row-oriented tables and regular views.
Migration/CLI integration is a separate development stage. Foreign keys and
pessimistic locks are not supported.

## Schema synchronization and DDL

For development, enable `synchronize: true`. As with other TypeORM drivers,
do not use automatic synchronization against production data. An unchanged
schema produces no DDL on subsequent synchronizations.

The driver reads paths through Scheme Service (`listDirectory`, `describePath`)
and columns, primary keys, indexes, defaults, and sequences through Table Service
(`describeTable`). Table Service sessions are separate from transactional Query
Service sessions and are closed after introspection. Relative and absolute
paths inside the connected database are accepted; `schema` on an entity denotes
a directory path, not a SQL schema. Unfiltered `getTables()` walks directories,
excluding system objects and index implementation tables.

Supported operations:

- Create/drop/rename tables. Every table must have a nonempty primary key.
- `@PrimaryGeneratedColumn()` on `Int16`, `Int32`, or `Int64` produces
  `SmallSerial`, `Serial`, or `BigSerial`; introspection recovers the underlying
  integer type and generation strategy. UUID generation remains client-side.
- Create/drop ordinary global synchronous indexes. `unique: true`, `@Unique`,
  and unique `@Index` declarations are emitted inside `CREATE TABLE`.
- Add/drop non-key columns. Adding a `NOT NULL` column requires a non-null
  literal DEFAULT, even when the table happens to be empty.
- Create/drop non-materialized views. TypeORM-managed view expressions are stored
  in `typeorm_metadata`, whose surrogate `BigSerial` primary key satisfies YDB's
  mandatory-PK requirement. Existence is checked against Scheme Service, not just
  metadata records. An external view without a stored definition can be listed
  and explicitly dropped, but cannot be automatically synchronized. Changes to
  view SQL made outside TypeORM are not detected from the stored definition.

DDL runs **without a transaction**, regardless of the schema synchronization
transaction setting. QueryRunner DDL methods reject an active transaction. A
sequence of schema changes can therefore be partially applied if a server error
occurs; automatic retries and automatic table rebuilding are not performed.

Renaming/changing an existing column (including type, nullability, default, or
Decimal precision/scale), changing the primary key, adding a unique index to an
existing table, and FOREIGN KEY/CHECK/EXCLUDE constraints are unsupported. The
synchronizer preflights these changes before executing DDL. It also rejects
combined column removal/addition rather than guessing that a rename is safe.
Write an explicit data migration when values must be transferred between columns.
Relations used with synchronization must set `createForeignKeyConstraints: false`.

Defaults are typed literals, including Decimal, dates, intervals, JSON and binary
values. Different literal spellings are compared by their typed values, not SQL
text. Explicit dynamic defaults such as `default: () => "CurrentUtcTimestamp()"`
are rejected by schema synchronization. Implicit `CreateDateColumn` and
`UpdateDateColumn` expressions are instead supplied by TypeORM in INSERT/UPDATE;
they do **not** create server-side DEFAULT or ON UPDATE clauses. Direct SQL
inserts outside TypeORM must supply those timestamps themselves.

DDL is recorded in QueryRunner SQL-memory mode. Dropping data is not reversible;
in particular, a dropped unique index cannot be recreated on an existing table.
No reverse ADD UNIQUE statement is fabricated, and SQL-memory generation rejects
dropping a column together with its unique indexes.

## Transactions

```typescript
await dataSource.transaction(async (manager) => {
    // Always use this manager, not the global manager/repository.
    await manager.update(Account, { id: 1 }, { balance: "10.000000000" })
    await manager.update(Account, { id: 2 }, { balance: "20.000000000" })
})
```

Each explicit transaction pins an attached session to one QueryRunner. Its
queries, begin, commit, and rollback use that session and node. Concurrent
queries on one runner are serialized. Releasing a runner rolls back an
unfinished transaction and closes its dedicated session. As with other
TypeORM drivers, `QueryRunner[Symbol.asyncDispose]()` commits an active
transaction before releasing it; do not confuse dispose with `release()`.

`save()` and `remove()` also use transactions by default. Their
`{ transaction: false }` option disables this behavior. Outside transactions,
queries borrow a pooled session and use YDB implicit transaction handling.
Neither path automatically retries failed queries.

| TypeORM isolation        | YDB mode                |
| ------------------------ | ----------------------- |
| `SERIALIZABLE` (default) | `serializableReadWrite` |
| `REPEATABLE READ`        | `snapshotReadWrite`     |

An explicit isolation level overrides the DataSource default. Other isolation
levels are rejected. Snapshot Read-Write requires cluster support: on YDB
26.2, the cluster setting `table_service_config.enable_snapshot_isolation_rw`
must be enabled. This is not a `feature_flags` entry. If disabled, the server
error is propagated; the driver never silently substitutes another mode.
Snapshot isolation may permit write skew. Nested transactions/savepoints,
DDL inside a transaction, and mixed DDL/DML scripts are unsupported.

A query failure invalidates the entire transaction. Further queries and commit
are rejected until rollback/release; they never fall back to implicit execution.
The original YDB error code and issues are preserved. `ABORTED` (`400040`)
means the whole transaction must be restarted, not just its last statement.

## Explicit retries

```typescript
import { withYdbRetry } from "typeorm"

const result = await withYdbRetry(
    dataSource,
    async (manager) => {
        // Read current state and recreate mutable entities on every attempt.
        const account = await manager.findOneByOrFail(Account, { id: 1 })
        // ...
        return account
    },
    { maxAttempts: 3, backoffMs: 10, isolationLevel: "SERIALIZABLE" },
)
```

This helper starts a new transaction and runner for each attempt. Only confirmed
YDB `ABORTED` is retried, with bounded exponential backoff and jitter. Uncertain
commit results (`UNDETERMINED` or transport errors), application errors, and
errors after a confirmed commit are not retried. `maxAttempts` includes the first
attempt. Defaults are three attempts and 10 ms initial backoff, capped at 1000 ms.
An optional `signal` cancels backoff and prevents further attempts; it does not
interrupt a currently running callback.

The callback and subscribers may execute more than once. Do not send emails,
publish messages, or perform other external side effects inside the retry block
unless the application independently makes them safe to repeat.

## Exact numeric and extended time types

| Column                   | Entity value                                    |
| ------------------------ | ----------------------------------------------- |
| `Decimal(p,s)`           | Decimal string, padded to `s` fractional digits |
| `Interval`, `Interval64` | Signed integer microsecond string               |
| `Date32`                 | ISO calendar date string                        |
| `Datetime64`             | ISO UTC string with second precision            |
| `Timestamp64`            | ISO UTC string with six fractional digits       |

```typescript
@Column("Decimal", { precision: 35, scale: 9 })
balance: string

@Column("Timestamp64")
eventTime: string // "1969-12-31T23:59:59.999999Z"
```

Decimal defaults to `(22,9)`. Writes accept strings or `bigint`, not floating
point numbers. Values exceeding precision/scale are rejected without rounding.
Non-finite Decimal values are rejected on both write and read.
Intervals accept integer strings or `bigint` in microseconds. Extended dates
accept ISO strings; years outside `0000`–`9999` use signed six-digit ISO years,
for example `+100000-01-02`. All values are checked against YDB's type ranges.
Existing `Date`, `Datetime`, and `Timestamp` behavior remains unchanged.

The same codecs are used for implicit and explicit queries, including container
results (`Optional`, `List`, `Tuple`, `Struct`, and `Dict`). Raw special-type
parameters can be constructed with `encodeYdbSpecial` from
`typeorm/driver/ydb/YdbValueCodec`; entity writes and find-options infer their
types from column metadata. SQL expressions are decoded using server result
types, not entity metadata.

## Pool lifecycle

`poolOptions.maxSize` limits all live sessions, including pinned transactions
(default 100). `waitQueueFactor` bounds waiting callers to `maxSize * factor`
(default 8). `acquireTimeout` bounds session acquisition (default 10000 ms).
`minSize` remains a reserved soft floor: the pool opens sessions lazily.
`connectTimeout` also bounds session creation and attachment. Losing an attach
stream invalidates the session and its transaction; neither is silently recreated
for an in-flight operation. Destroying the DataSource closes idle and pinned
sessions. Truncated or incomplete query streams are errors, never partial success.
