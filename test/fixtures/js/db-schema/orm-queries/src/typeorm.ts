import { InjectRepository } from '@nestjs/typeorm';
import { Column, Entity, EntityManager, PrimaryGeneratedColumn, Repository } from 'typeorm';

@Entity('members')
export class Member {
  @PrimaryGeneratedColumn() id: number;
  @Column({ name: 'display_name' }) displayName: string;
  @Column() email: string;
}

export class MemberService {
  constructor(@InjectRepository(Member) private readonly members: Repository<Member>) {}

  list() {
    return this.members.find({
      where: { email: 'x' },
      select: ['displayName'],
      order: { displayName: 'ASC' },
    });
  }
  add() {
    return this.members.insert({ displayName: 'a', email: 'b' });
  }
  rename() {
    return this.members.update({ email: 'b' }, { displayName: 'c' });
  }
  remove() {
    return this.members.delete({ id: 1 });
  }
}

export const viaManager = (m: EntityManager) => m.findOne(Member, { where: { id: 1 } });
