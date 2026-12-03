import { IsInt, IsOptional, IsString, ValidateNested } from 'class-validator';

export class OwnerDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  phone?: string;
}

export class BaseCatDto {
  @IsString()
  name: string;
}

export class CreateCatDto extends BaseCatDto {
  @IsInt()
  age: number;

  @IsOptional()
  @IsString()
  breed: string;

  @ValidateNested()
  owner: OwnerDto;

  toys?: string[];
}
