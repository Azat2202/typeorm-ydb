import { Column } from "../../../../../src/decorator/columns/Column"
import { PrimaryColumn } from "../../../../../src/decorator/columns/PrimaryColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"

@Entity("ydb_pair")
export class YdbPair {
    @PrimaryColumn()
    a: number

    @PrimaryColumn()
    b: string

    @Column()
    note: string
}
