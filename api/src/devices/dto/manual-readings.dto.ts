import { IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

// "Dia da leitura" as the panel's date input sends it (YYYY-MM-DD) - see
// readingInstant in manual-readings.service for how it is stored.
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class CreateManualDeviceDto {
  @IsString()
  customerId!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(64)
  serialNumber!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  model?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  customLabel?: string;

  @IsInt()
  @Min(1)
  @Max(999_999_999)
  pageCount!: number;

  @Matches(DAY, { message: 'day must be YYYY-MM-DD' })
  day!: string;
}

export class AddManualReadingDto {
  @IsInt()
  @Min(1)
  @Max(999_999_999)
  pageCount!: number;

  @Matches(DAY, { message: 'day must be YYYY-MM-DD' })
  day!: string;
}
