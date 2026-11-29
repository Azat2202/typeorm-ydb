import { Column } from "../../../../../src/decorator/columns/Column"
import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"

@Entity("ydb_token")
export class YdbToken {
    @PrimaryGeneratedColumn("uuid")
    id: string

    @Column()
    value: string
}
