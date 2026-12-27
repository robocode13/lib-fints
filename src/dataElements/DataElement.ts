export abstract class DataElement {
	isSensitive = false;

	constructor(
		public name: string,
		public minCount = 0,
		public maxCount = 1,
		public minVersion?: number,
		public maxVersion?: number,
	) {
		if (minCount < 0 || maxCount < 0 || minCount > maxCount) {
			throw new Error('invalid count range');
		}

		if (minVersion && maxVersion && minVersion > maxVersion) {
			throw new Error('invalid version range');
		}
	}

	/**
	 * Marks the element as one whose value debug output must not show, such as the PIN or a
	 * payment document: `toString()`, and with it `Message.toString()`, shows `***` instead. The
	 * encoded message is unchanged. Mark the elements of a data group, not the group.
	 */
	sensitive(): this {
		this.isSensitive = true;
		return this;
	}

	abstract encode(value: unknown, context: string[], version: number): string;
	abstract decode(text: string, version: number): unknown | unknown[] | Record<string, unknown>;

	maxValueCount(version: number): number {
		return this.isInVersion(version) ? 1 : 0;
	}

	isInVersion(version: number): boolean {
		return (
			(!this.minVersion || version >= this.minVersion) &&
			(!this.maxVersion || version <= this.maxVersion)
		);
	}

	toString(value: unknown): string {
		if (value !== undefined && value !== null && value !== '') {
			return `${this.name}: ${this.isSensitive ? '***' : value}`;
		} else if (this.minCount > 0) {
			return `${this.name}: <MISSING>`;
		} else {
			return '';
		}
	}
}
