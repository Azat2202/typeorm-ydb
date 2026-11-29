import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"
import { ManyToOne } from "../../../../../src/decorator/relations/ManyToOne"
import { YdbCategory } from "./YdbCategory"

@Entity("ydb_cascade")
export class YdbCascade {
    @PrimaryGeneratedColumn()
    id: number

    @ManyToOne(() => YdbCategory, { onDelete: "CASCADE" })
    category: YdbCategory
}
