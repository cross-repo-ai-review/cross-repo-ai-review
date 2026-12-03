import { Body, Controller, Get, Param, Post, Put } from '@nestjs/common';
import { CreateCatDto } from './cat.dto';

@Controller('cats')
export class CatsController {
  @Post()
  create(@Body() dto: CreateCatDto) {
    return dto;
  }

  @Put(':id')
  update(@Param('id') id: string, @Body() dto: Partial<CreateCatDto>) {
    return dto;
  }

  @Post('rename')
  rename(@Body('name') name: string) {
    return name;
  }

  @Get()
  all() {
    return [];
  }
}
