import { Column } from "../../../../../src/decorator/columns/Column"
import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"
import { JoinTable } from "../../../../../src/decorator/relations/JoinTable"
import { ManyToMany } from "../../../../../src/decorator/relations/ManyToMany"
import { ManyToOne } from "../../../../../src/decorator/relations/ManyToOne"
import { YdbCategory } from "./YdbCategory"
import { YdbUser } from "./YdbUser"

@Entity("ydb_photo")
export class YdbPhoto {
    @PrimaryGeneratedColumn()
    id: number

    @Column()
    url: string

    @ManyToOne(() => YdbUser, (user) => user.photos)
    user: YdbUser

    @ManyToMany(() => YdbCategory)
    @JoinTable({
        name: "ydb_photo_category",
        joinColumn: { name: "photoId" },
        inverseJoinColumn: { name: "categoryId" },
    })
    categories: YdbCategory[]
}
